import { randomUUID } from "node:crypto";
import {
  act,
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import {
  createDesignImageGrant,
  newDesign,
  reviseDesign,
} from "../../src/service/contracts/design.ts";
import type { EpicProjection } from "../../src/service/contracts/epic.ts";
import {
  type CadenceConversation,
  decodeWorkbenchCommand,
  type WorkbenchCommand,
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
import { useAppRosters } from "../../web/src/app/use-app-rosters";
import { ObservationAccess } from "../../web/src/client/observer";
import { cadenceExit } from "../../web/src/client/workflow-entry";
import { watchRun } from "../../web/src/client/workflow-observation";
import {
  AgentDock,
  type WorkflowAgent,
  WorkflowAgentGroup,
} from "../../web/src/components/workspace/AgentDock";
import { ToolStep } from "../../web/src/components/workspace/ChatSteps";
import {
  DesignCard,
  DesignLine,
  placeDesign,
} from "../../web/src/components/workspace/DesignCard.tsx";
import { RetainedStepResult } from "../../web/src/components/workspace/RetainedStepResult";
import { WorkflowAgentView } from "../../web/src/components/workspace/WorkflowAgentView";
import {
  AssignmentBoard,
  CircuitBreakerPanel,
  cancelWorkflow,
  DeliveryDetails,
  Deviations,
  EpicWavePanel,
  nextRunWindow,
  placeWorkflows,
  resumeWorkflow,
  rollbackWave,
  WorkflowAttemptSummary,
  WorkflowCard,
  WorkflowLine,
  WorkflowLineProgress,
  WorkflowRunState,
  WorkflowStepSummary,
  workflowLive,
} from "../../web/src/components/workspace/WorkflowPanel";
import {
  assignStepsToWaves,
  collapseWaveSlots,
  formatMilestoneCopy,
  selectWaveShortcuts,
} from "../../web/src/components/workspace/workflow/epic-projections";
import { recordedPatch } from "../../web/src/components/workspace/workflow/RecordedPatch";
import { RunTimeline } from "../../web/src/components/workspace/workflow/RunTimeline";
import { WorkflowOutcome } from "../../web/src/components/workspace/workflow/WorkflowLine";
import {
  liveWorkflowRuns,
  timelineIssues,
} from "../../web/src/components/workspace/workflow/workflow-telemetry";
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
  };
}
function client(
  _s: CadenceConversation,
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
        value: { kind: "accepted", commandId: c.commandId },
      };
    },
  });
  return { api, commands };
}
it("only exact unquoted exit inputs are exit intents", () => {
  expect(cadenceExit("退出 Cadence")).toBe(true);
  for (const text of [
    "好的",
    "他说退出 Cadence",
    "`退出 Cadence`",
    "```\nexit cadence\n```",
    "请解释退出 Cadence",
  ]) {
    expect(cadenceExit(text)).toBe(false);
  }
});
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
      <WorkflowLine client={new ServiceClient(transport())} run={r} />
    </LocaleProvider>,
  );
it("Stop binds the active execution, not just the persistent Epic ID", async () => {
  const { api, commands } = client(state());
  const executionId = randomUUID();
  const live = run({
    epic: { ...epicFixture(), activeExecutionId: executionId },
  });
  await cancelWorkflow(api, live, () => true);
  expect(commands).toMatchObject([
    { kind: "workflow-cancel", runId: live.id, executionId },
  ]);
});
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
/** The phase and age stay readable independently of the animated glyph. */
function pill(html: string): [string, string] {
  const found =
    /<span class="workflow-line-meta ep-state [\w-]+" title="([^"]*)">([\s\S]*?)<\/span>(?:<code class="workflow-branch-pill">[^<]*<\/code>)?<\/span>(?=<svg)/.exec(
      html,
    );
  if (!found) throw Error("the line's state pill is missing");
  return [found[1], found[2]];
}
it("a live workflow pairs the pulse with its phase and age, never its step list", () => {
  const live = run();
  const html = line(live);
  expect(html).toContain("Two independent outputs");
  expect(html).not.toContain('class="ghost workflow-line-stop"');
  expect(html).toContain('class="cadence-pulse working" aria-hidden="true"');
  expect(line(run({ phase: "planning" }))).toContain("cadence-pulse thinking");
  expect(line(run({ status: "queued" }))).toContain("cadence-pulse queued");
  const [tip, shown] = pill(html);
  expect(tip).toMatch(/^implementing · \d+h \d+m$/u);
  expect(shown).toBe(tip);
  expect(html).not.toContain("a, b");
  expect(html).not.toContain("worktree-a");
  expect(html).not.toContain("Writing a.txt");
  expect(html).not.toContain("Timing and runtime");
  const [zhTip, zhShown] = pill(line(live, "zh"));
  expect(zhTip).toMatch(/^实施中 · \d+ 小时 \d+ 分$/u);
  expect(zhShown).toBe(zhTip);
  const v2Single = run({
    epic: {
      ...epicFixture(),
      schema: "cadence-epic/2",
      totalWaves: 1,
      currentWave: 0,
      milestones: [epicFixture().milestones[0]],
      waves: [epicFixture().waves[0]],
      activeBreaker: null,
    },
  });
  expect(line(v2Single, "zh")).toContain("暂停");
  expect(line(v2Single, "en")).toContain('data-epic-pause="now"');
  const research = run({
    phase: "research",
    steps: [step("research-1", "research", "running")],
  });
  const [researchTip, researchShown] = pill(line(research, "zh"));
  expect(researchTip).toMatch(/^调研中 · \d+ 小时 \d+ 分$/u);
  expect(researchShown).toBe(researchTip);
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
  // same phase and age, whatever its assignments are doing.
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
    expect(shown).toBe(tip);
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
  expect(html).not.toContain("Showing steps on this page.");
  expect(board(current, "en", true)).toContain("Showing steps on this page.");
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
  expect(html).toContain('class="agent-dock-run-head" aria-expanded="true"');
  const currentButtons = (markup: string) =>
    markup.match(
      /<button\b[^>]*aria-current="true"[^>]*>[\s\S]*?<\/button>/g,
    ) ?? [];
  expect(currentButtons(html)).toHaveLength(1);
  expect(currentButtons(html)[0]).toContain('class="agent-dock-row active"');
  expect(currentButtons(html)[0]).toContain("implementation · ui</strong>");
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
      <WorkflowLineProgress run={r} now={now} onOpenStep={onOpenStep} />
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
    expect(expanded).toContain("Execution timeline");
    expect(expanded).toContain("deck-row");
    expect(expanded).toContain("<strong>a</strong>");
    expect(expanded).not.toContain("Current activity");
    expect(expanded).not.toContain("Open workflow details");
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
  expect(html).toMatch(/>Environment<.*>Implement<.*>Verify<.*>Merge</s);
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
          version: {
            epoch: randomUUID(),
            accessGeneration: 1,
            configRev: 1,
            catalogId: randomUUID(),
          },
        },
      }),
    ),
  ).toMatch(/>Environment<.*>Implement<.*>Verify<.*>Complete</s);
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
  expect(html).toContain(">Implement<");
  expect(html).toContain(">Merge<");
  // The running subagent row lives directly in the unified timeline with live elapsed time (now - started = 60s).
  expect(html).not.toContain("Current activity");
  expect(html).toContain("Execution timeline");
  expect(html).toMatch(
    /Write schema<.*>40s<\/time>.*Write a<.*>1m 0s<\/time>/s,
  );
  expect(html).not.toContain("Recent activity");
  expect(html).toContain("Write schema");
  // A step with a subagent opens its live context from the board and timeline.
  expect(html).toContain("Open subagent context");
  const zh = progress(live, now, "zh");
  expect(zh).not.toContain("当前进行");
  expect(zh).toContain("执行时间线");
  expect(zh).not.toContain("最近动态");
  expect(zh).toContain("合入");
});
it("a queued or idle run renders pending stages cleanly without an empty timeline", () => {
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
  expect(html).not.toContain("run-timeline");
  expect(html).not.toContain("Recent activity");
  expect(progress(queued, 1_120_000, "zh")).toContain("环境");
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
  expect(html).toContain(">Merge<");
  expect(html).toContain(
    "<code>9a94027ea14a0351c29deb872349614ad9bc7513</code>",
  );
  expect(html).toContain("1 named case(s) and repository checks passed");
  expect(html).toContain("Recorded checks");
  expect(html).toContain(">unit-1</code>");
  expect(html).toContain("Time elapsed");
  expect(html).toContain(">1m 12s</dd>");
  expect(html).not.toContain("Open workflow details");
  const zh = progress(done, 1_120_000, "zh");
  expect(zh).toContain("实际本地合并提交：");
  expect(zh).toContain("1 项具名用例和仓库门禁已通过");
  expect(zh).toContain("已用时间");
});
it("counts only observed hunk lines and distinguishes a partial patch from a list of files", () => {
  const patch = step(
    "inspect",
    "git",
    "completed",
    "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1,2 @@\n-old\n+new\n+other\n",
  );
  const delivery = run({
    status: "completed",
    phase: "finished",
    steps: [patch],
    changedFiles: ["a"],
  });
  const html = progress(delivery);
  expect(html).toContain("Observed diff");
  expect(html).toContain(">+2</span>");
  expect(html).toContain(">−1</span>");
  expect(html).not.toContain("Only part of this diff is shown.");
  expect(
    progress({ ...delivery, steps: [{ ...patch, truncated: true }] }),
  ).toContain("Only part of this diff is shown.");
  expect(progress({ ...delivery, steps: [] })).not.toContain("Observed diff");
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
  expect(pageHtml).toContain("Showing steps on this page.");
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
    '<span class="workflow-step-name">check · probe</span><span class="workflow-status unknown">unknown</span>',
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
    '<span class="workflow-step-name">check · perf-budget</span><span class="workflow-status failed">failed</span><span class="workflow-set-aside">set aside by a recorded deviation</span>',
  );
  expect(summary(accepted, earlier)).toBe(
    '<span class="workflow-step-name">check · perf-budget</span><span class="workflow-status failed">failed</span>',
  );
  expect(summary(accepted, unit)).toBe(
    '<span class="workflow-step-name">check · unit</span><span class="workflow-status completed">completed</span>',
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
it("keeps mobile Stop reachable before the workflow's turn loads without duplicating history", () => {
  const active = run({ status: "running" }, 150);
  const done = run({ status: "completed", phase: "finished" }, 50);
  const first = { header: { id: "first", at: 100 } };
  const last = { header: { id: "last", at: 200 } };
  for (const turns of [[], [last]]) {
    const partial = placeWorkflows(turns, [done, active], true, true);
    expect(partial.end).toEqual([active]);
    expect(partial.start).toEqual([]);
  }
  const loaded = placeWorkflows([first, last], [done, active], false, true);
  expect(loaded.start).toEqual([done]);
  expect(loaded.after.get(first.header.id)).toEqual([active]);
  expect(loaded.end).toEqual([]);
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
    expect(html).toContain("cadence-pulse");
    expect(html).not.toContain("Start implementation");
  }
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
  expect(saved).toContain("Expires in 30 days");
  expect(saved).toContain("Carried over local edits (2)");
  expect(saved).toContain("<code>b.txt</code>");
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
  expect(open).toContain(
    '<span class="design-mode-tag is-deliver">Implement directly</span>',
  );
  expect(open).not.toContain("design-note");
  expect(card({ ...d, next: "discuss" })).toContain(
    '<span class="design-mode-tag is-discuss">Discuss</span>',
  );
  expect(
    renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <DesignCard
          draft={{ ...d, next: "discuss" }}
          disabled={false}
          onReview={() => {}}
          onEdit={async () => ({ kind: "saved", draft: d })}
        />
      </LocaleProvider>,
    ),
  ).toContain('<span class="design-mode-tag is-discuss">讨论</span>');
  expect(
    renderToStaticMarkup(
      <LocaleProvider initial="zh">
        <DesignCard
          draft={d}
          disabled={false}
          onReview={() => {}}
          onEdit={async () => ({ kind: "saved", draft: d })}
        />
      </LocaleProvider>,
    ),
  ).toContain('<span class="design-mode-tag is-deliver">直接实施</span>');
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
  expect(card(selected)).toBe("");
  const zhLine = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <DesignLine draft={selected} active onOpen={() => {}} />
    </LocaleProvider>,
  );
  expect(zhLine).toContain("设计选项");
  expect(zhLine).toContain("已选择");
  expect(zhLine).toContain("查看或修改");

  // DesignCard and DesignLine surface bound image authorization in EN and ZH,
  // allow revoking before submission, and hide it for read-only/discuss drafts.
  const granted = {
    ...d,
    imageGrant: createDesignImageGrant(d.id, randomUUID(), {
      provider: "codex",
      model: "gpt-image-2.6-sunburst",
      api: "openai-images",
    }),
  };
  const grantedEn = card(granted);
  expect(grantedEn).toContain("design-image-grant");
  expect(grantedEn).toContain(
    "Image authorization: codex/gpt-image-2.6-sunburst (openai-images)",
  );
  expect(grantedEn).toContain("Remove image authorization");
  const grantedZh = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <DesignCard
        draft={granted}
        disabled={false}
        onReview={() => {}}
        onEdit={async () => ({ kind: "saved", draft: granted })}
      />
    </LocaleProvider>,
  );
  expect(grantedZh).toContain(
    "图像授权：codex/gpt-image-2.6-sunburst（openai-images）",
  );
  expect(grantedZh).toContain("取消图像授权");
  const grantedReadOnly = renderToStaticMarkup(
    <DesignCard
      draft={granted}
      disabled={false}
      readOnly
      onReview={() => {}}
      onEdit={async () => ({ kind: "saved", draft: granted })}
    />,
  );
  expect(grantedReadOnly).toContain("codex/gpt-image-2.6-sunburst");
  expect(grantedReadOnly).not.toContain("Remove image authorization");
  const grantedSubmitted = reviseDesign(
    granted,
    [{ question: "surface", option: "everywhere" }],
    true,
  );
  const grantedLine = renderToStaticMarkup(
    <DesignLine draft={grantedSubmitted} active onOpen={() => {}} />,
  );
  expect(grantedLine).toContain(
    "Image authorization: codex/gpt-image-2.6-sunburst (openai-images)",
  );
  expect(open).not.toContain("design-image-grant");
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
    retained: { digest: "d".repeat(64), files: 7 },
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
  failed.retained!.changes = { added: 3, changed: 3, deleted: 1 };
  expect(draw()).toContain("新增 3 · 修改 3 · 删除 1");
  failed.retained!.frozen = 2;
  expect(draw()).not.toContain("起草接力请求");
  delete failed.retained!.frozen;
  failed.status = "unknown";
  expect(draw()).not.toContain("起草接力请求");
  failed.status = "canceled";
  delivery.integration.status = "applied";
  expect(draw()).not.toContain("起草接力请求");
});

it("auto-expands the latest settled delivery across live->settled transitions and respects manual collapse", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  const root = createRoot(container as unknown as HTMLElement);
  let tree!: ReactElement;
  let currentRun = run({
    stage: "Implement",
    status: "running",
    phase: "implementing",
  });
  let isDefaultExpanded = false;
  function Probe() {
    tree = WorkflowLine({
      client: new ServiceClient(transport()),
      run: currentRun,
      defaultExpanded: isDefaultExpanded,
    });
    return null;
  }
  try {
    await act(async () => root.render(<Probe />));
    expect(renderToStaticMarkup(tree)).not.toContain("workflow-line-body");

    // Transition from running -> completed latest delivery: auto-expands and shows real changedFiles (capped at 5 + disclosure).
    currentRun = run({
      stage: "Deliver",
      status: "completed",
      phase: "finished",
      mergedCommit: "a".repeat(40),
      changedFiles: [
        "src/a.ts",
        "src/b.ts",
        "src/c.ts",
        "src/d.ts",
        "src/e.ts",
        "src/f.ts",
      ],
    });
    isDefaultExpanded = true;
    await act(async () => root.render(<Probe />));
    const expanded = renderToStaticMarkup(tree);
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain("workflow-line-body");
    expect(expanded).toContain("Changed files (6)");
    expect(expanded).toContain("src/e.ts");
    expect(expanded).toContain("+1 more files");

    // User manually collapses: subsequent re-renders must NOT re-expand it.
    const openBtn = hostButtons(tree).find(
      (b) =>
        (b.props as { className?: string }).className === "workflow-line-open",
    );
    if (!openBtn) throw new Error("missing workflow-line-open button");
    await act(async () => (openBtn.props as { onClick(): void }).onClick());
    expect(renderToStaticMarkup(tree)).not.toContain("workflow-line-body");

    await act(async () => root.render(<Probe />));
    expect(renderToStaticMarkup(tree)).not.toContain("workflow-line-body");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("shows truncated changedFilesTotal in WorkflowOutcome for both partial and dropped summaries", () => {
  const partial = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <WorkflowOutcome
        run={run({
          stage: "Deliver",
          status: "completed",
          phase: "finished",
          changedFiles: ["src/a.ts", "src/b.ts"],
          changedFilesTotal: 1500,
        })}
      />
    </LocaleProvider>,
  );
  expect(partial).toContain("Changed files (1500)");
  expect(partial).toContain(
    "Showing 2 of 1500 changed files (summary truncated).",
  );

  const dropped = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <WorkflowOutcome
        run={run({
          stage: "Deliver",
          status: "completed",
          phase: "finished",
          changedFiles: [],
          changedFilesTotal: 1024,
        })}
      />
    </LocaleProvider>,
  );
  expect(dropped).toContain("Changed files (1024)");
  expect(dropped).toContain("Summary truncated (1024 files changed).");
});

it("WorkflowCard distinguishes execution agreement read errors from missing agreements", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", {
    HTMLIFrameElement: class {},
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
  });
  const settled = run({
    stage: "Deliver",
    status: "completed",
    phase: "finished",
  });
  for (const [code, expectedText] of [
    ["corrupt-selected", "Configuration invalid."],
    ["unavailable", "Execution agreement unavailable."],
  ] as const) {
    const container = Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: new EventTarget(),
    });
    const root = createRoot(container as unknown as HTMLElement);
    const api = new ServiceClient({
      ...transport(),
      workbenchRead: async (req) => {
        if (req.kind === "workflow")
          return {
            kind: "ok",
            value: {
              kind: "workflow",
              commandId: null,
              response: { type: "run", run: settled },
            },
          };
        if (req.kind === "workflow-agreement")
          return {
            kind: "error",
            error: {
              code,
              effect: "none",
              recovery: "operator",
            },
          };
        return { kind: "ok", value: { kind: "workflows", runs: [] } };
      },
    });
    let view!: ReactElement;
    function Probe() {
      const card = WorkflowCard({ client: api, id: settled.id });
      const C = card.type as (p: unknown) => ReactElement;
      view = C(card.props);
      return null;
    }
    try {
      await act(async () => root.render(<Probe />));
      const findDetails = (node: ReactNode): ReactElement | undefined => {
        if (!isValidElement(node)) return undefined;
        const props = node.props as {
          children?: ReactNode;
          onToggle?: (e: { currentTarget: { open: boolean } }) => void;
        };
        if (
          node.type === "details" &&
          renderToStaticMarkup(node).includes("Execution agreement")
        )
          return node;
        for (const child of Children.toArray(props.children)) {
          const hit = findDetails(child);
          if (hit) return hit;
        }
        return undefined;
      };
      const agreementDetails = findDetails(view);
      expect(agreementDetails).toBeDefined();
      await act(async () => {
        (
          agreementDetails!.props as {
            onToggle(e: { currentTarget: { open: boolean } }): void;
          }
        ).onToggle({ currentTarget: { open: true } });
      });
      await act(async () => {});
      const html = renderToStaticMarkup(view);
      expect(html).toContain(expectedText);
      expect(html).toContain("Try again");
      expect(html).not.toContain("No execution agreement.");
    } finally {
      await act(async () => root.unmount());
    }
  }
  vi.unstubAllGlobals();
});

it("recordedPatch handles blank context lines, CRLF diffs, and trailing newlines without false partial flags", () => {
  // Multi-hunk LF diff with blank context lines (empty string instead of " ") and a trailing blank context line.
  const blankContext = step(
    "inspect",
    "git",
    "completed",
    [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,4 +1,4 @@",
      " first",
      "",
      "-old1",
      "+new1",
      " last",
      "@@ -10,3 +10,3 @@",
      "-old2",
      "+new2",
      " mid",
      "",
      "",
    ].join("\n"),
  );
  expect(recordedPatch(blankContext)).toMatchObject({
    added: 2,
    removed: 2,
    partial: false,
  });

  // CRLF diff starting with ---/+++ headers and containing blank context lines.
  const crlf = step(
    "inspect",
    "check",
    "completed",
    [
      "--- a/win.txt",
      "+++ b/win.txt",
      "@@ -1,3 +1,4 @@",
      " line1",
      "",
      "-old",
      "+new1",
      "+new2",
      "",
    ].join("\r\n"),
  );
  expect(recordedPatch(crlf)).toMatchObject({
    added: 2,
    removed: 1,
    partial: false,
  });

  // Truncated diff ending in \n while still missing a context line must stay partial: true.
  const truncatedHunk = step(
    "inspect",
    "git",
    "completed",
    "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n-old\n+new\n",
  );
  expect(recordedPatch(truncatedHunk)).toMatchObject({
    added: 1,
    removed: 1,
    partial: true,
  });
});

it("keeps recovery local to the accepted planner's wave and preserves cleanup warnings after merge", () => {
  const epic = epicFixture();
  const old = step("route-plan", "planning", "failed", "prior wave rejected");
  const cleanup = step(
    "worktree-remove-child",
    "git",
    "failed",
    "ignored files retained",
  );
  const merged = step("epic-wave-0-done", "checkpoint", "completed");
  const rejected = step(
    "route-plan",
    "planning",
    "failed",
    "earlier route rejection",
  );
  const fixed = step("route-plan", "planning", "completed");
  const stillFailed = step(
    "cleanup-checkpoint-refs",
    "check",
    "failed",
    "current check failed",
  );
  const steps = [
    old,
    cleanup,
    merged,
    rejected,
    fixed,
    stillFailed,
    { ...step("red", "check", "failed"), expectedRed: true as const },
  ];
  const record = run({ steps, epic, stepsBefore: 12 });
  const groups = timelineIssues(record, steps);
  expect(groups.counts).toEqual({
    current: 1,
    recovered: 1,
    history: 1,
    cleanup: 1,
  });
  expect(groups.byId.get(old.id)).toBe("history");
  expect(groups.byId.get(rejected.id)).toBe("recovered");
  expect(groups.byId.get(stillFailed.id)).toBe("current");
  expect(
    timelineIssues({ ...record, status: "completed" }, steps).byId.get(
      cleanup.id,
    ),
  ).toBe("cleanup");
  const html = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <RunTimeline run={record} showAll />
    </LocaleProvider>,
  );
  for (const name of [
    "历史异常（1）",
    "已恢复（1）",
    "需关注（1）",
    "清理警告（1）",
    "后续规划已成功",
    "current check failed",
    "ignored files retained",
    "仅筛选当前已加载的步骤",
  ])
    expect(html).toContain(name);
  expect(html).not.toContain("earlier route rejection");
  expect(rejected.status).toBe("failed");
});

it("does not mark a previous refusal recovered on a new attempt, a different job or a rolled-back checkpoint", () => {
  const epic = epicFixture();
  epic.waves[0].status = "pending";
  epic.waves[0].checkpointCommit = null;
  const rejection = step("route-plan", "planning", "failed");
  const steps = [
    rejection,
    step("route-plan", "planning", "running"),
    step("unrelated", "planning", "completed"),
    step("epic-wave-0-done", "checkpoint", "completed"),
    step("route-plan", "planning", "completed"),
  ];
  expect(timelineIssues(run({ epic }), steps).byId.get(rejection.id)).toBe(
    "current",
  );
});

it("RunTimeline marks expectedRed baseline failures with the baseline class instead of failed", () => {
  const baselineStep: WorkflowStep = {
    ...step("case", "check", "failed"),
    expectedRed: true,
    exitCode: 1,
  };
  const realFailure = step("unit", "check", "failed");
  const html = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <RunTimeline run={run({ steps: [baselineStep, realFailure] })} />
    </LocaleProvider>,
  );
  expect(html).toContain(
    '<li class="baseline"><button type="button" class="workflow-step-toggle" aria-expanded="false"><span class="workflow-step-name">check · case</span><span class="workflow-status baseline">Expected baseline failure observed</span></button></li>',
  );
  expect(html).toContain(
    '<li class="failed"><button type="button" class="workflow-step-toggle" aria-expanded="false"><span class="workflow-step-name">check · unit</span><span class="workflow-status failed">failed</span></button></li>',
  );
});

it("ChatSteps renders a localized label and icon for cadence_step tool calls", () => {
  const turn = {
    header: {
      id: "t1",
      status: "completed" as const,
      notice: "",
      omitted: { thinking: false, media: false, other: false },
      steps: 1,
      stable: 1,
      entry: "t1",
      at: 1000,
    },
    steps: [
      {
        id: "call-step",
        role: "tool" as const,
        text: "",
        clipped: false,
        name: "cadence_step",
        target: "step-1",
        error: false,
        parts: 1,
        state: "completed" as const,
      },
    ],
    detail: async () => ({
      id: "call-step",
      role: "tool" as const,
      name: "cadence_step",
      args: "{}",
      text: "step detail",
      error: false,
    }),
  };
  const en = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <ToolStep turn={turn} index={0} step={turn.steps[0]} />
    </LocaleProvider>,
  );
  expect(en).toContain('title="cadence_step">Read workflow step</span>');
  const zh = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <ToolStep turn={turn} index={0} step={turn.steps[0]} />
    </LocaleProvider>,
  );
  expect(zh).toContain('title="cadence_step">读取工作流步骤</span>');
});

function epicFixture(): EpicProjection {
  return {
    epicId: "epic-ui",
    status: "blocked",
    currentWave: 1,
    totalWaves: 2,
    contractDigest: "a".repeat(64),
    limits: {
      maxWaves: 8,
      maxParallel: 4,
      maxTaskRetries: 2,
      maxWaveRetries: 2,
      maxScopeViolations: 2,
      maxVerifierRepairs: 2,
    },
    milestones: [
      {
        id: "m1",
        title: "Foundation contracts",
        acceptance: "All contract decoders pass",
        status: "done",
      },
      {
        id: "m2",
        title: "Wave execution",
        acceptance: "Integration checks and verifier pass",
        status: "blocked",
      },
    ],
    waves: [
      {
        index: 0,
        milestoneIds: ["m1"],
        status: "done",
        baseCommit: "1".repeat(40),
        checkpointCommit: "2".repeat(40),
        checkpointRef: "refs/cadence/epics/epic-ui/wave-0",
        retries: 0,
        tasks: [
          {
            id: "contract-types",
            title: "Lock contract DTOs",
            stage: 0,
            after: [],
            writeScope: { allow: ["src/contracts/**"] },
            state: "completed",
            retries: 0,
            scopeViolations: 0,
            evidence: [],
          },
        ],
        verifierVerdict: {
          verdict: "approved",
          summary: "Wave 1 verified cleanly.",
          findings: [],
          reviewedAt: 1000,
          attempt: 1,
        },
      },
      {
        index: 1,
        milestoneIds: ["m2"],
        status: "blocked",
        baseCommit: "2".repeat(40),
        checkpointCommit: null,
        checkpointRef: null,
        retries: 2,
        tasks: [
          {
            id: "worker-a",
            title: "Build scheduler",
            stage: 1,
            after: [],
            writeScope: {
              allow: ["src/scheduler.ts"],
              denyHotspots: ["package.json"],
            },
            acceptance: {
              redBaseline: {
                description: "Lock contention test fails initially",
                observed: "failed",
              },
              greenCriteria: {
                description: "FIFO lock tests pass",
                outputAssertions: { mustMatch: ["passed"] },
              },
              protectedTestPaths: ["test/locks.test.ts"],
            },
            state: "failed",
            retries: 2,
            scopeViolations: 1,
            evidence: ["test/locks.test.ts"],
            specDispute: {
              id: "disp-ui",
              taskId: "worker-a",
              kind: "contradiction",
              protectedPath: "test/locks.test.ts",
              expected: "FIFO order",
              observed: "LIFO fixture assertion",
              proposal: "Confirm FIFO ordering",
            },
          },
          {
            id: "integrate-entry",
            title: "Wire entrypoint",
            stage: 2,
            after: ["worker-a"],
            writeScope: { allow: ["src/index.ts"] },
            state: "pending",
            retries: 0,
            scopeViolations: 0,
            evidence: [],
          },
        ],
        verifierVerdict: {
          verdict: "changes_requested",
          summary: "Missing edge-case assertion.",
          contractDrift: "None",
          checkedCommands: ["bun test test/locks.test.ts"],
          findings: [
            {
              severity: "blocker",
              path: "src/scheduler.ts",
              detail: "Exclusive barrier overlapped unlocked task",
              acceptanceRef: "m2",
            },
          ],
          reviewedAt: 2000,
          attempt: 1,
        },
      },
    ],
    activeBreaker: {
      id: "breaker-1",
      reason: "retry-limit",
      waveIndex: 1,
      taskId: "worker-a",
      summary: "Task worker-a exceeded maxTaskRetries.",
      completedWaves: [0],
      evidence: ["results/locks.json", "test/locks.test.ts"],
      options: ["resume", "retry-wave", "rollback-wave", "abort"],
      createdAt: 3000,
    },
  };
}

function workerPause() {
  const epic = epicFixture();
  epic.schema = "cadence-epic/2";
  epic.status = "paused";
  epic.controlRevision = 3;
  const wave = epic.waves[1];
  wave.status = "paused";
  wave.startedAt = 1000;
  wave.retries = 0;
  epic.waveSummaries = epic.waves.map((item) => ({
    index: item.index,
    baseCommit: item.baseCommit,
    checkpointCommit: item.checkpointCommit,
    checkpointRef: item.checkpointRef,
    retries: item.retries,
    status: item.index === 0 ? "done" : "paused",
    milestoneId: item.milestoneIds[0],
    title: epic.milestones[item.index].title,
    attemptNo: item.index + 1,
    agreementDigest: "b".repeat(64),
    contractRevision: 1,
    taskCount: item.tasks.length,
    completedTaskCount: 0,
  }));
  const breaker = epic.activeBreaker!;
  breaker.summary = "Wave paused after failure: sdk-failure";
  breaker.evidence = ["sdk-failure"];
  breaker.options = ["resume", "retry-wave", "abort"];
  epic.activePause = { ...breaker, kind: "breaker", waveMilestoneId: "m2" };
  const failed: WorkflowStep = {
    ...step("worker-a", "implementation", "failed"),
    milestoneId: "m2",
    waveIndex: 1,
    attemptNo: 2,
    workerFailure: {
      stage: "auth-model",
      class: "provider-registration-conflict",
      sdkEvents: 0,
      preflight: "UNKNOWN",
      requestPrepared: false,
      actualResponseStatus: "UNKNOWN",
      retryAttempts: 0,
      modelOutputBytes: 0,
    },
  };
  return run({
    status: "paused",
    phase: "finished",
    epic,
    steps: [failed, step("cleanup", "git", "completed")],
  });
}

it("shows the paused worker and measured request evidence, not a running clock or inferred network outage", () => {
  const paused = workerPause();
  const en = line(paused);
  expect(en).toContain("Not running. Waiting for your decision.");
  expect(en).toContain("Failed worker: implementation");
  expect(en).toContain(paused.steps[0].id);
  expect(en).toContain("Wave attempt: 2");
  expect(en).toContain(
    "Failure stage: auth-model · provider-registration-conflict",
  );
  expect(en).toContain(
    "SDK events: 0 · Model output: 0 B · Model request retries: 0",
  );
  expect(en).toContain(
    "Preflight: unknown · Request preparation not observed · HTTP response status unknown",
  );
  expect(en).toContain("Wave retry counter: 0");
  expect(en).toContain("Assignment retry counter: 2");
  expect(en).toContain("also covers other execution failures");
  expect(en).toContain("Check Pi extensions");
  expect(en).not.toMatch(/Network error|Retrying model request/);
  expect(en).toContain('data-breaker-decision="retry-wave"');
  expect(en).not.toContain('data-breaker-decision="rollback-wave"');
  expect(progress(paused, 10000)).toContain('epic-wave-elapsed">2s');
  expect(progress(paused, 50000)).toContain('epic-wave-elapsed">2s');
  expect(renderToStaticMarkup(<WorkflowRunState run={paused} />)).not.toContain(
    "finished",
  );
  const zh = line(paused, "zh");
  expect(zh).toContain("当前未运行，等待你选择下一步。");
  expect(zh).toContain("失败的子代理：实施");
  expect(zh).toContain("模型请求重试：0 次");
  expect(zh).toContain("HTTP 响应状态未知");
  expect(zh).toContain("检查 Pi 扩展");
  expect(zh).toContain("不能据此认定");
  expect(zh).toContain("重试当前波次");
  expect(zh).not.toContain("网络错误");
  const retained = run({
    ...paused,
    steps: [step("previous", "review", "running")],
  });
  expect(liveWorkflowRuns([retained])).toEqual([]);
});

it("keeps earlier attempts out of a new pause and does not invent telemetry for legacy runs or restarts", () => {
  const paused = workerPause();
  const current = paused.steps[0];
  const prior: WorkflowStep = {
    ...current,
    id: `worker-a-${randomUUID()}`,
    attemptNo: 1,
    workerFailure: {
      ...current.workerFailure!,
      class: "transport-failure",
      stage: "prompt",
      requestPrepared: true,
      actualResponseStatus: 503,
      sdkEvents: 12,
      modelOutputBytes: 48,
      retryAttempts: 2,
    },
  };
  paused.steps = [prior, current];
  expect(timelineIssues(paused, paused.steps).byId.get(prior.id)).toBe(
    "history",
  );
  const panel = () =>
    renderToStaticMarkup(<CircuitBreakerPanel run={paused} />);
  expect(panel()).not.toContain("transport-failure");
  delete current.workerFailure;
  expect(panel()).toContain("No worker diagnostics recorded");
  expect(panel()).not.toMatch(/HTTP response|SDK events|Model request retries/);
  paused.steps = [prior];
  expect(panel()).not.toContain("Failed worker");
  prior.attemptNo = 2;
  prior.milestoneId = "m1";
  expect(panel()).not.toContain("Failed worker");
  prior.milestoneId = "m2";
  expect(panel()).toContain("HTTP response: 503");
  expect(panel()).toContain("Model request retries: 2");
  expect(panel()).toContain("SDK events: 12 · Model output: 48 B");
  const pause = paused.epic!.activePause!;
  delete pause.taskId;
  prior.kind = "planning";
  prior.id = `route-plan-${randomUUID()}`;
  expect(panel()).toContain("Failed worker: Plan");
  paused.steps.push({
    ...step("route-plan", "planning", "completed"),
    attemptNo: 2,
    milestoneId: "m2",
  });
  expect(panel()).not.toContain("Failed worker");
  paused.steps.pop();
  pause.kind = "crash-recovery";
  pause.reason = "owner-restarted";
  expect(panel()).toContain("owner-restarted");
  expect(panel()).not.toMatch(/Failed worker|retry-limit/);
});

it("refreshes the exact paused run after a confirmed recovery without a stream or another user Send", async () => {
  const paused = workerPause();
  const unrelated = workerPause();
  const reads: string[] = [];
  const commands: WorkbenchCommand[] = [];
  const api = new ServiceClient({
    ...transport(),
    workbenchRead: async (req) => {
      if (req.kind !== "workflow") throw new Error("unexpected read");
      reads.push(req.id);
      const record = req.id === unrelated.id ? unrelated : paused;
      return {
        kind: "ok",
        value: {
          kind: "workflow",
          commandId: null,
          response: {
            type: "run",
            run: commands.length ? { ...record, status: "running" } : record,
          },
        },
      };
    },
    workbenchCommand: async (command) => {
      commands.push(command);
      return {
        kind: "ok",
        value: { kind: "accepted", commandId: command.commandId },
      };
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  const root = createRoot(container as unknown as HTMLElement);
  const sub = watchRun(api, paused.id, () => {});
  const other = watchRun(api, unrelated.id, () => {});
  let tree!: ReactElement;
  function Probe() {
    const view = WorkflowLineProgress({
      run: paused,
      client: api,
      reader: api,
    });
    const breaker = Children.toArray(view.props.children).find(
      (
        child,
      ): child is ReactElement<Parameters<typeof CircuitBreakerPanel>[0]> =>
        isValidElement(child) && child.type === CircuitBreakerPanel,
    );
    if (!breaker) throw new Error("Missing recovery panel");
    const panel = CircuitBreakerPanel(breaker.props);
    if (!panel) throw new Error("Missing recovery options");
    tree = panel;
    return null;
  }
  const click = async (label: string) => {
    const btn = hostButtons(tree).find((b) =>
      renderToStaticMarkup(b).includes(label),
    );
    const props = btn?.props;
    if (
      !props ||
      typeof props !== "object" ||
      !("onClick" in props) ||
      typeof props.onClick !== "function"
    )
      throw new Error(`Missing ${label}`);
    const { onClick } = props;
    await act(async () => onClick());
  };
  try {
    await act(async () => root.render(<Probe />));
    expect(sub.snapshot()?.run?.status).toBe("paused");
    await click("Retry wave");
    paused.epic!.controlRevision = 4;
    await act(async () => root.render(<Probe />));
    expect(renderToStaticMarkup(tree)).not.toContain("Confirm decision");
    await click("Retry wave");
    expect(commands).toEqual([]);
    await click("Confirm decision");
    expect(commands).toEqual([
      {
        kind: "workflow-resume",
        commandId: expect.any(String),
        runId: paused.id,
        breakerId: paused.epic!.activePause!.id,
        controlRevision: 4,
        decision: "retry-wave",
      },
    ]);
    expect(reads).toEqual([paused.id, unrelated.id, paused.id]);
    expect(sub.snapshot()?.run?.status).toBe("running");
    expect(other.snapshot()?.run?.status).toBe("paused");
  } finally {
    sub.release();
    other.release();
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("renders Epic milestones, Phase 0/1/2 Wave DAG, acceptance/verifier verdicts, and hides them on legacy non-epic runs", () => {
  // Legacy non-epic run renders nothing from EpicWavePanel or CircuitBreakerPanel.
  const legacy = run();
  expect(
    renderToStaticMarkup(
      <LocaleProvider initial="en">
        <EpicWavePanel run={legacy} />
        <CircuitBreakerPanel run={legacy} />
      </LocaleProvider>,
    ),
  ).toBe("");

  const pausedEpic = run({
    status: "paused",
    phase: "verifying",
    epic: epicFixture(),
  });
  const en = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <WorkflowLineProgress run={pausedEpic} />
    </LocaleProvider>,
  );
  // Milestones + progress
  expect(en).toContain("Epic milestones");
  expect(en).toContain("1 / 2 completed");
  expect(en).toContain("Foundation contracts");
  expect(en).toContain("Wave execution");
  // Unified Subagent rows (stage-ordered) + checkpoint + writeScope
  expect(en).toContain('class="wf-agent-list"');
  expect(en).toContain('class="wf-agent-role role-engineer">Engineer</span>');
  expect(en).toContain("refs/cadence/epics/epic-ui/wave-0");
  expect(en).toContain("src/scheduler.ts");
  expect(en).toContain("package.json");
  expect(en).toContain("Scope violations: 1");
  // Acceptance + spec dispute + Independent Verifier verdict & findings
  expect(en).toContain("Red baseline");
  expect(en).toContain("Green criteria");
  expect(en).toContain("Output assertions");
  expect(en).toContain("Protected tests (1)");
  expect(en).toContain("Spec dispute");
  expect(en).toContain("Independent verifier");
  expect(en).toContain("changes_requested");
  expect(en).toContain("Exclusive barrier overlapped unlocked task");
  // Circuit breaker summary
  expect(en).toContain("Circuit breaker paused Wave 2");
  expect(en).toContain("Completed waves preserved");
  expect(en).toContain("results/locks.json");

  // Chinese localization coverage
  const zh = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <WorkflowLineProgress run={pausedEpic} />
    </LocaleProvider>,
  );
  expect(zh).toContain("Epic 里程碑");
  expect(zh).toContain('class="wf-agent-role role-engineer">实施</span>');
  expect(zh).toContain("独立验证者");
  expect(zh).toContain("需修改");
  expect(zh).toContain("波次 2 已触发熔断暂停");
  expect(zh).toContain(
    "不能据此认定模型请求重试次数达上限或任务修复次数已用尽",
  );
});

it("dispatches confirmed workflow-resume and per-wave workflow-rollback commands from CircuitBreakerPanel and EpicWavePanel", async () => {
  const pausedEpic = run({
    status: "paused",
    phase: "verifying",
    epic: epicFixture(),
  });
  expect(workflowLive(pausedEpic)).toBe(true);
  const { api, commands } = client(state());

  // Direct helper gate check.
  expect(
    await resumeWorkflow(
      api,
      pausedEpic,
      { breakerId: "breaker-1", decision: "resume" },
      () => false,
    ),
  ).toBe("stale");
  expect(await rollbackWave(api, pausedEpic, 0, () => false)).toBe("stale");
  expect(commands).toEqual([]);

  // Stateful React confirmation flow for CircuitBreakerPanel, EpicWavePanel & WorkflowLine.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  const root = createRoot(container as unknown as HTMLElement);
  let lineTree!: ReactElement;
  let breakerTree!: ReactElement;
  let waveTree!: ReactElement;
  const changed = vi.fn();
  const realCanAct = (r: WorkflowRun) =>
    r.epoch === pausedEpic.epoch && workflowLive(r);
  function Probe() {
    lineTree = WorkflowLine({
      client: api,
      run: pausedEpic,
      defaultExpanded: false,
      canCancelWorkflow: realCanAct,
      canRecoverWorkflow: realCanAct,
      onChanged: changed,
    });
    breakerTree = CircuitBreakerPanel({
      run: pausedEpic,
      client: api,
      canAct: realCanAct,
      onChanged: changed,
    }) as ReactElement;
    waveTree = EpicWavePanel({
      run: pausedEpic,
      client: api,
      canAct: realCanAct,
      onChanged: changed,
    }) as ReactElement;
    return null;
  }
  try {
    await act(async () => root.render(<Probe />));
    // Paused WorkflowLine defaults expanded even when defaultExpanded is false,
    // shows paused breaker status (not a ticking clock), and collapses on first click.
    const initialLineHtml = renderToStaticMarkup(lineTree);
    expect(initialLineHtml).toContain('aria-expanded="true"');
    expect(initialLineHtml).toContain("workflow-line-body");
    expect(initialLineHtml).toContain("paused · retry-limit");
    const toggleBtn = hostButtons(lineTree).find(
      (b) =>
        (b.props as { className?: string }).className === "workflow-line-open",
    );
    if (!toggleBtn) throw new Error("WorkflowLine toggle button missing");
    await act(async () => (toggleBtn.props as { onClick(): void }).onClick());
    const collapsedLineHtml = renderToStaticMarkup(lineTree);
    expect(collapsedLineHtml).toContain('aria-expanded="false"');
    expect(collapsedLineHtml).not.toContain("workflow-line-body");
    await act(async () => (toggleBtn.props as { onClick(): void }).onClick());
    expect(renderToStaticMarkup(lineTree)).toContain('aria-expanded="true"');

    // Step 1: click Resume -> opens confirmation (no command dispatched yet).
    const resumeBtn = hostButtons(breakerTree).find(
      (b) =>
        (b.props as { "data-breaker-decision"?: string })[
          "data-breaker-decision"
        ] === "resume",
    );
    if (!resumeBtn) throw new Error("Resume button missing");
    expect((resumeBtn.props as { disabled?: boolean }).disabled).toBe(false);
    await act(async () => (resumeBtn.props as { onClick(): void }).onClick());
    expect(commands).toHaveLength(0);
    // Step 2: click Confirm decision -> dispatches workflow-resume.
    const confirmBreakerBtn = hostButtons(breakerTree).find((b) =>
      renderToStaticMarkup(b).includes("Confirm decision"),
    );
    if (!confirmBreakerBtn) throw new Error("Confirm decision button missing");
    await act(async () =>
      (confirmBreakerBtn.props as { onClick(): Promise<void> }).onClick(),
    );
    expect(commands).toEqual([
      {
        kind: "workflow-resume",
        commandId: expect.any(String),
        runId: pausedEpic.id,
        breakerId: "breaker-1",
        decision: "resume",
      },
    ]);
    expect(Object.hasOwn(commands[0], "epoch")).toBe(false);

    // Step 3: click Rollback to Wave 1 -> opens confirmation (no rollback yet).
    const rollbackBtn = hostButtons(waveTree).find((b) =>
      renderToStaticMarkup(b).includes("Rollback to Wave 1"),
    );
    if (!rollbackBtn) throw new Error("Rollback button missing");
    expect((rollbackBtn.props as { disabled?: boolean }).disabled).toBe(false);
    await act(async () => (rollbackBtn.props as { onClick(): void }).onClick());
    expect(commands).toHaveLength(1);
    // Step 4: click Confirm rollback -> dispatches workflow-rollback.
    const confirmRollbackBtn = hostButtons(waveTree).find((b) =>
      renderToStaticMarkup(b).includes("Confirm rollback"),
    );
    if (!confirmRollbackBtn) throw new Error("Confirm rollback button missing");
    await act(async () =>
      (confirmRollbackBtn.props as { onClick(): Promise<void> }).onClick(),
    );
    expect(commands).toHaveLength(2);
    expect(commands[1]).toEqual({
      kind: "workflow-rollback",
      commandId: expect.any(String),
      runId: pausedEpic.id,
      waveIndex: 0,
    });
    expect(Object.hasOwn(commands[1], "epoch")).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("allows post-restart Epic resume and per-wave rollback while keeping Stop epoch-gated and offline owners disabled", async () => {
  const oldEpoch = randomUUID();
  const restartedEpoch = randomUUID();
  const pausedOldRun = run({
    epoch: oldEpoch,
    status: "paused",
    phase: "verifying",
    epic: epicFixture(),
  });
  const settledOldRun = run({
    epoch: oldEpoch,
    status: "completed",
    phase: "finished",
    epic: {
      ...epicFixture(),
      status: "completed",
      activeBreaker: null,
    },
  });
  const runningCurrentRun = run({
    epoch: restartedEpoch,
    status: "running",
    phase: "implementing",
    epic: {
      ...epicFixture(),
      status: "active",
      activeBreaker: null,
    },
  });

  // 1. Direct helper payloads: resumeWorkflow & rollbackWave omit epoch while
  //    cancelWorkflow keeps exact epoch: run.epoch.
  const helperCommands: WorkbenchCommand[] = [];
  const restartedApi = new ServiceClient({
    ...transport(),
    workbenchRead: async (req) => {
      if (req.kind === "workflow")
        return {
          kind: "ok",
          value: {
            kind: "workflow",
            commandId: null,
            response: { type: "run", run: pausedOldRun },
          },
        };
      return {
        kind: "ok",
        value: { kind: "conversations", entries: [], next: null },
      };
    },
    workbenchCommand: async (raw) => {
      const decoded = decodeWorkbenchCommand(raw);
      helperCommands.push(raw);
      if (
        (decoded.kind === "workflow-resume" ||
          decoded.kind === "workflow-rollback") &&
        decoded.epoch !== undefined &&
        decoded.epoch !== restartedEpoch
      ) {
        return { kind: "error", error: publicError("stale") };
      }
      return {
        kind: "ok",
        value: { kind: "accepted", commandId: decoded.commandId },
      };
    },
  });
  expect(
    await resumeWorkflow(restartedApi, pausedOldRun, {
      breakerId: "breaker-1",
      decision: "retry-wave",
      note: "post-restart retry",
    }),
  ).toBe("");
  expect(await rollbackWave(restartedApi, pausedOldRun, 0)).toBe("");
  expect(
    await cancelWorkflow(restartedApi, runningCurrentRun, () => true),
  ).toBe("");
  expect(helperCommands).toHaveLength(3);
  expect(Object.hasOwn(helperCommands[0], "epoch")).toBe(false);
  expect(helperCommands[0]).toMatchObject({
    kind: "workflow-resume",
    runId: pausedOldRun.id,
    breakerId: "breaker-1",
    decision: "retry-wave",
    note: "post-restart retry",
  });
  expect(Object.hasOwn(helperCommands[1], "epoch")).toBe(false);
  expect(helperCommands[1]).toMatchObject({
    kind: "workflow-rollback",
    runId: pausedOldRun.id,
    waveIndex: 0,
  });
  expect(helperCommands[2]).toMatchObject({
    kind: "workflow-cancel",
    epoch: restartedEpoch,
    runId: runningCurrentRun.id,
  });

  // 2. useAppRosters decouples canRecoverWorkflow from stale run.epoch while
  //    keeping canCancelWorkflow strictly epoch-gated and disabling both offline.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal("document", {
    documentElement: {},
    title: "",
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
  });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  const root = createRoot(container as unknown as HTMLElement);
  const access = new ObservationAccess();
  let rosters!: ReturnType<typeof useAppRosters>;
  let lineTree!: ReactElement;
  let cardView!: ReactElement;
  let breakerTree!: ReactElement;
  let waveTree!: ReactElement;

  const makeSource = (opts: {
    online: boolean;
    withActionCurrent?: boolean;
  }) => ({
    handoffs: 0,
    client: restartedApi,
    access,
    attachmentVersion: 2,
    allocationSignal: new AbortController().signal,
    observeChats: false,
    observeWorkflows: false,
    historyAllowed: opts.online,
    rosterScope: "ws1",
    modelEpoch: opts.online ? restartedEpoch : undefined,
    wrongWorkspace: false,
    projectObserved: true,
    signInRequired: false,
    conversationAvailable: true,
    connectionFailed: !opts.online,
    connectionBusy: false,
    connectionReady: opts.online,
    allocated: (epoch?: string) => opts.online && epoch === restartedEpoch,
    ...(opts.withActionCurrent
      ? { actionCurrent: () => opts.online }
      : undefined),
    refresh: () => opts.online,
    chatKey: "p1:chat-1",
    readSelected: () => true,
  });
  const nav = {
    chatId: "chat-1",
    freshChatId: null,
    newConversationCwd: "/project",
    filesConversationId: "files",
    historyTitle: "",
  };

  function Probe({
    online,
    withActionCurrent = true,
  }: {
    online: boolean;
    withActionCurrent?: boolean;
  }) {
    rosters = useAppRosters({
      source: makeSource({ online, withActionCurrent }),
      nav,
    });
    lineTree = WorkflowLine({
      client: restartedApi,
      run: pausedOldRun,
      canCancelWorkflow: rosters.canCancelWorkflow,
      canRecoverWorkflow: rosters.canRecoverWorkflow,
    });
    const card = WorkflowCard({
      client: restartedApi,
      id: pausedOldRun.id,
      canCancelWorkflow: rosters.canCancelWorkflow,
      canRecoverWorkflow: rosters.canRecoverWorkflow,
    });
    const CardView = card.type as (p: unknown) => ReactElement;
    cardView = CardView(card.props);
    breakerTree = CircuitBreakerPanel({
      run: pausedOldRun,
      client: restartedApi,
      canAct: rosters.canRecoverWorkflow,
    }) as ReactElement;
    waveTree = EpicWavePanel({
      run: pausedOldRun,
      client: restartedApi,
      canAct: rosters.canRecoverWorkflow,
    }) as ReactElement;
    return null;
  }

  try {
    // 2a. Online restarted owner with actionCurrent: oldEpoch cancel is false,
    //     oldEpoch recovery is true, running epic recovery is false.
    await act(async () => root.render(<Probe online withActionCurrent />));
    expect(rosters.canCancelWorkflow(pausedOldRun)).toBe(false);
    expect(rosters.canRecoverWorkflow(pausedOldRun)).toBe(true);
    expect(rosters.chat.canCancelWorkflow(pausedOldRun)).toBe(false);
    expect(rosters.chat.canRecoverWorkflow(pausedOldRun)).toBe(true);
    expect(rosters.canRecoverWorkflow(settledOldRun)).toBe(true);
    expect(rosters.canCancelWorkflow(runningCurrentRun)).toBe(true);
    expect(rosters.canRecoverWorkflow(runningCurrentRun)).toBe(false);
    expect(
      rosters.canCancelWorkflow({ ...pausedOldRun, epoch: restartedEpoch }),
    ).toBe(false);

    // 2b. WorkflowLine omits inline Stop while ALL 4 Circuit Breaker buttons
    //     and Wave Rollback button stay enabled; WorkflowCard keeps Stop disabled.
    const onlineLineHtml = renderToStaticMarkup(
      <LocaleProvider initial="en">{lineTree}</LocaleProvider>,
    );
    expect(onlineLineHtml).not.toContain('class="ghost workflow-line-stop"');
    for (const decision of ["resume", "retry-wave", "rollback-wave", "abort"]) {
      const btnMatch = onlineLineHtml.match(
        new RegExp(`<button[^>]*data-breaker-decision="${decision}"[^>]*>`),
      );
      expect(btnMatch?.[0]).toBeTruthy();
      expect(btnMatch?.[0]).not.toContain("disabled=");
    }
    const onlineRollbackMatch = onlineLineHtml.match(
      /<button[^>]*class="ghost epic-rollback-btn"[^>]*>/,
    );
    expect(onlineRollbackMatch?.[0]).toBeTruthy();
    expect(onlineRollbackMatch?.[0]).not.toContain("disabled=");

    const onlineCardHtml = renderToStaticMarkup(
      <LocaleProvider initial="en">{cardView}</LocaleProvider>,
    );
    expect(onlineCardHtml).toMatch(
      /<button[^>]*class="danger"[^>]*disabled=""[^>]*>Cancel workflow — request stop<\/button>/,
    );
    for (const decision of ["resume", "retry-wave", "rollback-wave", "abort"]) {
      const btnMatch = onlineCardHtml.match(
        new RegExp(`<button[^>]*data-breaker-decision="${decision}"[^>]*>`),
      );
      expect(btnMatch?.[0]).toBeTruthy();
      expect(btnMatch?.[0]).not.toContain("disabled=");
    }
    const cardRollbackMatch = onlineCardHtml.match(
      /<button[^>]*class="ghost epic-rollback-btn"[^>]*>/,
    );
    expect(cardRollbackMatch?.[0]).toBeTruthy();
    expect(cardRollbackMatch?.[0]).not.toContain("disabled=");

    // 2c. Clicking & confirming Circuit Breaker and Wave Rollback dispatches
    //     without stale run.epoch and succeeds against restarted owner.
    helperCommands.length = 0;
    const abortBtn = hostButtons(breakerTree).find(
      (b) =>
        (b.props as { "data-breaker-decision"?: string })[
          "data-breaker-decision"
        ] === "abort",
    );
    if (!abortBtn) throw new Error("Abort button missing");
    expect((abortBtn.props as { disabled?: boolean }).disabled).toBe(false);
    await act(async () => (abortBtn.props as { onClick(): void }).onClick());
    const confirmBreaker = hostButtons(breakerTree).find((b) =>
      renderToStaticMarkup(b).includes("Confirm decision"),
    );
    if (!confirmBreaker) throw new Error("Confirm decision button missing");
    expect((confirmBreaker.props as { disabled?: boolean }).disabled).toBe(
      false,
    );
    await act(async () =>
      (confirmBreaker.props as { onClick(): Promise<void> }).onClick(),
    );
    expect(helperCommands).toHaveLength(1);
    expect(Object.hasOwn(helperCommands[0], "epoch")).toBe(false);
    expect(helperCommands[0]).toMatchObject({
      kind: "workflow-resume",
      runId: pausedOldRun.id,
      breakerId: "breaker-1",
      decision: "abort",
    });

    const waveRollbackBtn = hostButtons(waveTree).find((b) =>
      renderToStaticMarkup(b).includes("Rollback to Wave 1"),
    );
    if (!waveRollbackBtn) throw new Error("Wave rollback button missing");
    expect((waveRollbackBtn.props as { disabled?: boolean }).disabled).toBe(
      false,
    );
    await act(async () =>
      (waveRollbackBtn.props as { onClick(): void }).onClick(),
    );
    const confirmWaveRollback = hostButtons(waveTree).find((b) =>
      renderToStaticMarkup(b).includes("Confirm rollback"),
    );
    if (!confirmWaveRollback)
      throw new Error("Confirm rollback button missing");
    expect((confirmWaveRollback.props as { disabled?: boolean }).disabled).toBe(
      false,
    );
    await act(async () =>
      (confirmWaveRollback.props as { onClick(): Promise<void> }).onClick(),
    );
    expect(helperCommands).toHaveLength(2);
    expect(Object.hasOwn(helperCommands[1], "epoch")).toBe(false);
    expect(helperCommands[1]).toMatchObject({
      kind: "workflow-rollback",
      runId: pausedOldRun.id,
      waveIndex: 0,
    });

    // 2d. Fallback without actionCurrent (using connectionReady + allocated(modelEpoch)).
    await act(async () =>
      root.render(<Probe online withActionCurrent={false} />),
    );
    expect(rosters.canCancelWorkflow(pausedOldRun)).toBe(false);
    expect(rosters.canRecoverWorkflow(pausedOldRun)).toBe(true);

    // 2e. Offline / stopped owner disables ALL mutation buttons (Stop, all 4
    //     Circuit Breaker decisions, and Wave Rollback) on both WorkflowLine
    //     and WorkflowCard.
    await act(async () =>
      root.render(<Probe online={false} withActionCurrent />),
    );
    expect(rosters.canCancelWorkflow(pausedOldRun)).toBe(false);
    expect(rosters.canRecoverWorkflow(pausedOldRun)).toBe(false);
    const offlineLineHtml = renderToStaticMarkup(
      <LocaleProvider initial="en">{lineTree}</LocaleProvider>,
    );
    expect(offlineLineHtml).not.toContain('class="ghost workflow-line-stop"');
    for (const decision of ["resume", "retry-wave", "rollback-wave", "abort"]) {
      const btnMatch = offlineLineHtml.match(
        new RegExp(`<button[^>]*data-breaker-decision="${decision}"[^>]*>`),
      );
      expect(btnMatch?.[0]).toContain('disabled=""');
    }
    const offlineRollbackMatch = offlineLineHtml.match(
      /<button[^>]*class="ghost epic-rollback-btn"[^>]*>/,
    );
    expect(offlineRollbackMatch?.[0]).toContain('disabled=""');

    const offlineCardHtml = renderToStaticMarkup(
      <LocaleProvider initial="en">{cardView}</LocaleProvider>,
    );
    expect(offlineCardHtml).toMatch(
      /<button[^>]*class="danger"[^>]*disabled=""[^>]*>Cancel workflow — request stop<\/button>/,
    );
    for (const decision of ["resume", "retry-wave", "rollback-wave", "abort"]) {
      const btnMatch = offlineCardHtml.match(
        new RegExp(`<button[^>]*data-breaker-decision="${decision}"[^>]*>`),
      );
      expect(btnMatch?.[0]).toContain('disabled=""');
    }
    const offlineCardRollbackMatch = offlineCardHtml.match(
      /<button[^>]*class="ghost epic-rollback-btn"[^>]*>/,
    );
    expect(offlineCardRollbackMatch?.[0]).toContain('disabled=""');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("counts the other finished members when only the last agent of the current wave is shown", () => {
  const epic: EpicProjection = {
    ...epicFixture(),
    status: "active",
    activeBreaker: null,
  };
  epic.waves[1].status = "integrating";
  const prior = {
    ...step("prior-error", "implementation", "failed"),
    waveIndex: 0,
  };
  const settled = ["first", "second", "last"].map((id) => ({
    ...step(id, "implementation", "completed"),
    waveIndex: 1,
  }));
  const html = line(run({ epic, steps: [...settled, prior] }));
  expect(html).toContain('title="W2 · last ·');
  expect(html).toContain('class="deck-shortcuts-more">+2</span>');
  expect(html).not.toContain('class="deck-issues"');
  expect(html).not.toContain('title="W2 · prior-error');

  const focused = line(
    run({
      epic,
      steps: [
        prior,
        { ...step("active", "implementation", "running"), waveIndex: 1 },
        { ...step("problem", "implementation", "failed"), waveIndex: 1 },
        ...settled,
      ],
    }),
  );
  expect(focused).toContain('title="W2 · active ·');
  expect(focused).toContain('title="W2 · problem ·');
  expect(focused).toContain('title="1 need attention"');
  expect(focused).not.toContain('class="deck-shortcuts-more"');
  expect(focused).not.toContain('title="W2 · last ·');
});

it("scopes multi-wave Epic header focus, wave-local subagent chips, retry folding, deduplicated titles, archived agents and wave sibling tabs", async () => {
  // 1. Pure copy deduplication for historical clipped Chinese milestones.
  const dedup = formatMilestoneCopy(
    "W01 · P0 击退中切图。三条互斥写轨：前段截断",
    "W01 · P0 击退中切图。三条互斥写轨：前段截断后半完整验收内容。",
  );
  expect(dedup).toEqual({
    headline: "W01 · P0 击退中切图",
    detail: "三条互斥写轨：前段截断后半完整验收内容。",
  });

  // 2. Build a 5-wave Epic matching the live 28-wave scenario:
  //    - Wave 0 (m1): done & merged with 5 subagents (including historical repair/verifier failures)
  //    - Wave 1 (m2): active integrating with 3 recovered route-plan failures, 1 ok plan,
  //                   3 done DAG tasks, and 1 running main-visual (30%, 105 tools)
  //    - Waves 2..4 (m3..m5): pending
  const w0PlanId = `route-plan-${randomUUID()}`;
  const w0YardId = `yard-${randomUUID()}`;
  const w0Repair1Id = `repair-1-${randomUUID()}`;
  const w0Ver1Id = `independent-verifier: wave 0 (#1)-${randomUUID()}`;
  const w0Ver2Id = `independent-verifier: wave 0 (#2)-${randomUUID()}`;
  const w0DoneId = `epic-wave-0-done-${randomUUID()}`;
  const w1PlanFail1 = `route-plan-${randomUUID()}`;
  const w1PlanFail2 = `route-plan-${randomUUID()}`;
  const w1PlanFail3 = `route-plan-${randomUUID()}`;
  const w1PlanOk = `route-plan-${randomUUID()}`;
  const w1YardB1 = `yard-b1-${randomUUID()}`;
  const w1PanB2 = `pan-b2-${randomUUID()}`;
  const w1YardView = `yard-view-${randomUUID()}`;
  const w1MainVisual = `main-visual-${randomUUID()}`;
  const now = 1_700_005_000_000;

  const makeAgentStep = (
    id: string,
    kind: WorkflowStep["kind"],
    status: WorkflowStep["status"],
    extra: Partial<WorkflowStep> = {},
  ): WorkflowStep => ({
    id,
    childRunId: randomUUID(),
    kind,
    status,
    text: "",
    exitCode: status === "completed" ? 0 : status === "running" ? null : 1,
    truncated: false,
    ...extra,
  });

  const steps: WorkflowStep[] = [
    makeAgentStep(w0PlanId, "planning", "completed"),
    makeAgentStep(w0YardId, "implementation", "completed"),
    makeAgentStep(w0Repair1Id, "implementation", "failed"),
    makeAgentStep(w0Ver1Id, "review", "rejected"),
    makeAgentStep(w0Ver2Id, "review", "completed"),
    {
      id: w0DoneId,
      kind: "checkpoint",
      status: "completed",
      text: "Wave 0 merged",
      exitCode: null,
      truncated: false,
    },
    makeAgentStep(w1PlanFail1, "planning", "failed"),
    makeAgentStep(w1PlanFail2, "planning", "failed"),
    makeAgentStep(w1PlanFail3, "planning", "failed"),
    makeAgentStep(w1PlanOk, "planning", "completed"),
    makeAgentStep(w1YardB1, "implementation", "completed"),
    makeAgentStep(w1PanB2, "implementation", "completed"),
    makeAgentStep(w1YardView, "implementation", "completed"),
    makeAgentStep(w1MainVisual, "implementation", "running", {
      live: {
        toolCount: 105,
        currentTool: "bash",
        currentTarget: "scripts/capture_visual.sh",
        contextTokens: 150_000,
        contextWindow: 500_000,
      },
    }),
  ];

  const multiEpic: EpicProjection = {
    epicId: "epic-multi",
    status: "active",
    currentWave: 1,
    totalWaves: 5,
    contractDigest: "c".repeat(64),
    limits: {
      maxWaves: 8,
      maxParallel: 4,
      maxTaskRetries: 2,
      maxWaveRetries: 2,
      maxScopeViolations: 2,
      maxVerifierRepairs: 2,
    },
    activeBreaker: null,
    milestones: [
      {
        id: "m1",
        title: "W01 · P0 击退中切图。三条互斥写轨：旧截断",
        acceptance: "W01 · P0 击退中切图。三条互斥写轨：旧截断完整版。",
        status: "done",
      },
      {
        id: "m2",
        title: "W02 · P0 正式小院 B1→B2。从中文菜单进小院",
        acceptance: "W02 · P0 正式小院 B1→B2。从中文菜单进小院并逐帧验收。",
        status: "active",
      },
      {
        id: "m3",
        title: "W03 · B3 互换房主",
        acceptance: "自动对局收口。",
        status: "pending",
      },
      {
        id: "m4",
        title: "W04 · P1 C1",
        acceptance: "轻击连段与反制。",
        status: "pending",
      },
      {
        id: "m5",
        title: "W05 · P2 发行准备",
        acceptance: "完整打包验收。",
        status: "pending",
      },
    ],
    waves: [
      {
        index: 0,
        milestoneIds: ["m1"],
        status: "done",
        baseCommit: "1".repeat(40),
        checkpointCommit: "2".repeat(40),
        checkpointRef: "refs/cadence/epics/epic-multi/wave-0",
        retries: 0,
        startedAt: now - 7_200_000,
        settledAt: now - 3_600_000,
        tasks: [
          {
            id: "yard",
            title: "固定小院蓝图",
            stage: 1,
            after: [],
            writeScope: { allow: ["core/world"] },
            state: "completed",
            retries: 0,
            scopeViolations: 0,
            evidence: [],
          },
        ],
        verifierVerdict: {
          verdict: "approved",
          summary: "Wave 0 passed",
          findings: [],
          reviewedAt: now - 3_600_000,
          attempt: 2,
        },
      },
      {
        index: 1,
        milestoneIds: ["m2"],
        status: "integrating",
        baseCommit: "2".repeat(40),
        checkpointCommit: null,
        checkpointRef: null,
        retries: 0,
        startedAt: now - 1_800_000,
        tasks: [
          {
            id: "yard-b1",
            title: "常驻小院会话与 B1",
            stage: 0,
            after: [],
            writeScope: { allow: ["core/yard"] },
            state: "completed",
            retries: 0,
            scopeViolations: 0,
            evidence: [],
          },
          {
            id: "pan-b2",
            title: "宽扇形主动击回",
            stage: 1,
            after: ["yard-b1"],
            writeScope: { allow: ["core/combat"] },
            state: "completed",
            retries: 0,
            scopeViolations: 0,
            evidence: [],
          },
          {
            id: "yard-view",
            title: "小院键鼠控制",
            stage: 1,
            after: ["yard-b1"],
            writeScope: { allow: ["ui/yard"] },
            state: "completed",
            retries: 0,
            scopeViolations: 0,
            evidence: [],
          },
          {
            id: "main-visual",
            title: "正式 Main 装配与逐帧验收",
            stage: 2,
            after: ["pan-b2", "yard-view"],
            writeScope: { allow: ["scenes/main.tscn"] },
            state: "running",
            retries: 0,
            scopeViolations: 0,
            evidence: [],
          },
        ],
      },
      {
        index: 2,
        milestoneIds: ["m3"],
        status: "pending",
        baseCommit: "2".repeat(40),
        checkpointCommit: null,
        checkpointRef: null,
        retries: 0,
        tasks: [],
      },
      {
        index: 3,
        milestoneIds: ["m4"],
        status: "pending",
        baseCommit: "2".repeat(40),
        checkpointCommit: null,
        checkpointRef: null,
        retries: 0,
        tasks: [],
      },
      {
        index: 4,
        milestoneIds: ["m5"],
        status: "pending",
        baseCommit: "2".repeat(40),
        checkpointCommit: null,
        checkpointRef: null,
        retries: 0,
        tasks: [],
      },
    ],
  };

  const liveRun = run({
    status: "running",
    phase: "verifying",
    stage: "Implement",
    mergedCommit: "2".repeat(40),
    notice: "Engineer: 正式 Main 装配与逐帧验收",
    tasks: [
      {
        id: "yard-b1",
        title: "常驻小院会话与 B1",
        after: [],
        state: "completed",
      },
      {
        id: "pan-b2",
        title: "宽扇形主动击回",
        after: ["yard-b1"],
        state: "completed",
      },
      {
        id: "yard-view",
        title: "小院键鼠控制",
        after: ["yard-b1"],
        state: "completed",
      },
      {
        id: "main-visual",
        title: "正式 Main 装配与逐帧验收",
        after: ["pan-b2", "yard-view"],
        state: "running",
      },
    ],
    steps,
    epic: multiEpic,
    diagnostics: {
      acceptedAt: now - 7_200_000,
      acquiredAt: now - 7_190_000,
      settledAt: null,
      owner: {
        version: "2.5.15",
        build: "a".repeat(64),
        entry: "src/service-host.mjs",
        pid: 1,
        node: "22.19.0",
        platform: "linux",
        startedAt: now - 8_000_000,
      },
    },
  });

  // Checkpoint-boundary wave assignment handles pre-waveIndex runs accurately.
  const waveMap = assignStepsToWaves(liveRun, steps);
  expect(waveMap.get(w0YardId)).toBe(0);
  expect(waveMap.get(w0DoneId)).toBe(0);
  expect(waveMap.get(w1PlanFail1)).toBe(1);
  expect(waveMap.get(w1MainVisual)).toBe(1);

  const html = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <WorkflowLine
        client={new ServiceClient(transport())}
        run={liveRun}
        defaultExpanded
        onOpenStep={() => {}}
      />
    </LocaleProvider>,
  );

  // Collapsed header shows current-wave W2 focus (30%), NOT Wave 0's 1..4 or false red ▲ 5!
  const collapsedHtml = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <WorkflowLine
        client={new ServiceClient(transport())}
        run={liveRun}
        onOpenStep={() => {}}
      />
    </LocaleProvider>,
  );
  expect(collapsedHtml).toContain("<span>W2</span>");
  expect(collapsedHtml).toContain("30%");
  expect(collapsedHtml).not.toContain('class="deck-issues"');
  expect(collapsedHtml).not.toContain("+13");
  expect(collapsedHtml).toContain('class="workflow-progress-bar"');

  // Expanded header hides duplicate shortcuts/progress bar and shows Wave 2 unified rows.
  expect(html).not.toContain('class="deck-shortcuts"');
  expect(html).toContain("30%");
  expect(html).toContain("wf-ctx-ring");
  expect(html).not.toContain('class="deck-issues"');
  expect(html).not.toContain("+13");
  // Header reflects active wave status ("集成中") instead of stale run.phase ("验证中").
  expect(html).toContain("集成中");
  // Single progress surface when expanded: segmented 5-wave rail replaces duplicate hairline bar.
  expect(html).not.toContain('class="workflow-progress-bar"');
  expect(html.match(/data-wave-segment="/g)).toHaveLength(5);
  // m1 collapsed with wave-local subagent chips on its right; m2 expanded with fused live telemetry.
  expect(html).toContain('data-wave-index="0"');
  expect(html).toMatch(/class="epic-wave done collapsed" data-wave-index="0"/);
  expect(html).toMatch(
    /class="epic-wave integrating current expanded" data-wave-index="1"/,
  );
  // m2 live task card carries context fill, tool count and deduplicated detail.
  expect(html).toContain("--deck-fill:30%");
  expect(html).toContain("工具 105");
  expect(html).toContain("从中文菜单进小院并逐帧验收。");
  // Per-wave stage strip does NOT falsely mark Local merge done from Wave 0's mergedCommit.
  expect(html).toContain("epic-wave-stages");
  expect(html).not.toContain('class="workflow-board"');
  // Pending m3..m5 folded into 1 summary bar with next-wave preview; raw timeline collapsed.
  expect(html).toContain("待执行里程碑（3）");
  expect(html).toContain("下一波：m3 · W03 · B3 互换房主");
  expect(html).toContain("run-timeline-collapsed");
  expect(html).toContain("执行日志与检查");

  // 3. Durable wave.agents survives step archiving (`stepsBefore > 0`) on Wave 0!
  const archivedAgentStepId = `yard-archived-${randomUUID()}`;
  const archivedRun = run({
    ...liveRun,
    stepsBefore: 128,
    steps: steps.slice(6), // Wave 0 steps completely paged out!
    epic: {
      ...multiEpic,
      waves: [
        {
          ...multiEpic.waves[0],
          agents: [
            {
              stepId: archivedAgentStepId,
              childRunId: randomUUID(),
              label: "yard",
              kind: "implementation",
              status: "completed",
              taskId: "yard",
            },
          ],
        },
        ...multiEpic.waves.slice(1),
      ],
    },
  });
  const archivedHtml = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <EpicWavePanel run={archivedRun} onOpenStep={() => {}} />
    </LocaleProvider>,
  );
  expect(archivedHtml).toContain("epic-wave-chips");
  expect(archivedHtml).toContain("固定小院蓝图");

  // 4. Retry-chain slot folding + tail/active-priority keeps main-visual visible even in 4 slots.
  const m2Entries = [
    ...steps.slice(6).map((s) => ({
      stepId: s.id,
      childRunId: s.childRunId,
      waveIndex: 1,
      label: workflowAgentLabel(s.id),
      title: workflowAgentLabel(s.id),
      kind: s.kind,
      status: s.status,
      taskId: ["yard-b1", "pan-b2", "yard-view", "main-visual"].includes(
        workflowAgentLabel(s.id),
      )
        ? workflowAgentLabel(s.id)
        : undefined,
      step: s,
      issueCategory: s.status === "failed" ? ("recovered" as const) : undefined,
      isActive: s.status === "running",
      isCurrentIssue: false,
      archived: false,
    })),
  ];
  const m2Slots = collapseWaveSlots(m2Entries);
  expect(m2Slots).toHaveLength(5);
  expect(m2Slots[0].priorFailures).toBe(3);
  const selected = selectWaveShortcuts(m2Slots, 4);
  expect(selected.visible.map((s) => s.latest.label)).toEqual([
    "yard-b1",
    "pan-b2",
    "yard-view",
    "main-visual",
  ]);
  expect(selected.hiddenCount).toBe(1);
  expect(selected.currentIssues).toBe(0);
  expect(selected.recoveredCount).toBe(3);

  // 5. Single-wave 1-milestone Epic degenerates cleanly without redundant milestone rail.
  const singleWaveRun = run({
    status: "running",
    phase: "implementing",
    stage: "Implement",
    epic: {
      ...multiEpic,
      currentWave: 0,
      totalWaves: 1,
      milestones: [multiEpic.milestones[0]],
      waves: [multiEpic.waves[0]],
    },
  });
  const singleHtml = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <EpicWavePanel run={singleWaveRun} />
    </LocaleProvider>,
  );
  expect(singleHtml).toContain("epic-panel single-wave");
  expect(singleHtml).not.toContain("epic-wave-rail");

  // 6. WorkflowAgentView groups siblings by wave on multi-wave Epics.
  const agentRunApi = new ServiceClient({
    ...transport(),
    workbenchRead: async (req) => {
      if (req.kind === "workflow")
        return {
          kind: "ok",
          value: {
            kind: "workflow",
            commandId: null,
            response: { type: "run", run: liveRun },
          },
        };
      if (req.kind === "workflow-transcript")
        return {
          kind: "ok",
          value: {
            kind: "workflow-transcript",
            turn: {
              id: randomUUID(),
              epoch: liveRun.epoch,
              status: "running",
              items: [],
              notice: "",
              omitted: { thinking: false, media: false, other: false },
            },
          },
        };
      return {
        kind: "ok",
        value: { kind: "conversations", entries: [], next: null },
      };
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  const root = createRoot(container as unknown as HTMLElement);
  let agentTree!: ReactElement;
  function AgentProbe() {
    const outer = WorkflowAgentView({
      client: agentRunApi,
      agent: { runId: liveRun.id, stepId: w1MainVisual, label: "main-visual" },
      backLabel: "Back",
      onBack: () => {},
      onOpenAgent: () => {},
    });
    const Inner = outer.type as (p: unknown) => ReactElement;
    agentTree = Inner(outer.props);
    return null;
  }
  try {
    await act(async () => root.render(<AgentProbe />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const viewHtml = renderToStaticMarkup(
      <LocaleProvider initial="zh">{agentTree}</LocaleProvider>,
    );
    expect(viewHtml).toContain("workflow-agent-waves");
    expect(viewHtml).toContain("W1 · m1 (5)");
    expect(viewHtml).toContain("W2 · m2 (8)");
    expect(viewHtml).toContain("main-visual");
    // Wave 0's yard should NOT clutter Wave 2's active sibling bar!
    expect(viewHtml).not.toContain(`data-sibling-step="${w0YardId}"`);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("renders Option B unified Subagent rows and dispatches single-wave v2 Pause and Resume from WorkflowLine header", async () => {
  const { api, commands } = client(state());
  const planId = `route-plan-${randomUUID()}`;
  const engAId = `yard-day-${randomUUID()}`;
  const engBId = `yard-fx-${randomUUID()}`;
  const singleV2Epic: EpicProjection = {
    ...epicFixture(),
    schema: "cadence-epic/2",
    epicId: "epic-opt-b",
    status: "active",
    currentWave: 0,
    totalWaves: 1,
    activeBreaker: null,
    controlRevision: 2,
    activeExecutionId: randomUUID(),
    milestones: [
      {
        id: "m1",
        title: "Daytime courtyard vertical slice",
        acceptance: "Pass courtyard regression",
        status: "active",
      },
    ],
    waves: [
      {
        index: 0,
        milestoneIds: ["m1"],
        status: "executing",
        baseCommit: "a".repeat(40),
        checkpointCommit: null,
        checkpointRef: null,
        retries: 0,
        startedAt: 1_000_000,
        tasks: [
          {
            id: "yard-day",
            title: "Courtyard architecture and lighting",
            stage: 1,
            after: [],
            writeScope: { allow: ["src/scenes/CourtyardDay.ts"] },
            state: "running",
            stepId: engAId,
            retries: 0,
            scopeViolations: 0,
            evidence: [],
          },
          {
            id: "yard-fx",
            title: "Octagonal courtyard stone and shader",
            stage: 1,
            after: [],
            writeScope: { allow: ["src/shaders/courtyardGround.glsl"] },
            state: "running",
            stepId: engBId,
            retries: 0,
            scopeViolations: 0,
            evidence: [],
          },
        ],
      },
    ],
  };
  const liveRun = run({
    goal: "Deliver V2 daytime courtyard",
    status: "running",
    phase: "implementing",
    stage: "Implement",
    delivery: observed(),
    epic: singleV2Epic,
    steps: [
      {
        ...step("worktree-integration", "git", "completed"),
        waveIndex: 0,
      },
      {
        id: planId,
        childRunId: randomUUID(),
        waveIndex: 0,
        kind: "planning",
        status: "completed",
        text: "",
        exitCode: 0,
        truncated: false,
        timing: timing(1_000_000, 1_243_000),
      },
      {
        id: engAId,
        childRunId: randomUUID(),
        waveIndex: 0,
        kind: "implementation",
        status: "running",
        text: "",
        exitCode: null,
        truncated: false,
        live: {
          toolCount: 338,
          currentTool: "exec",
          currentTarget: "bun test tests/courtyard-regression.test.ts",
          contextTokens: 260_000,
          contextWindow: 1_000_000,
        },
      },
      {
        id: engBId,
        childRunId: randomUUID(),
        waveIndex: 0,
        kind: "implementation",
        status: "running",
        text: "",
        exitCode: null,
        truncated: false,
        live: {
          toolCount: 142,
          currentTool: "edit",
          currentTarget: "src/shaders/courtyardGround.glsl",
          contextTokens: 410_000,
          contextWindow: 1_000_000,
        },
      },
    ],
  });

  const expandedHtml = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <WorkflowLine
        client={api}
        run={liveRun}
        defaultExpanded
        onOpenStep={() => {}}
      />
    </LocaleProvider>,
  );
  // Flat Option B single-wave: no outer milestone accordion or phase boxes,
  // unified Subagent list with Planner + 2 parallel Engineers + live strips + rings.
  expect(expandedHtml).toContain('class="epic-panel single-wave"');
  expect(expandedHtml).not.toContain('class="epic-phase');
  expect(expandedHtml).toContain('class="wf-agent-list"');
  expect(expandedHtml).toContain(
    'class="wf-agent-role role-planner">规划</span>',
  );
  expect(
    expandedHtml.match(/class="wf-agent-role role-engineer">实施<\/span>/g),
  ).toHaveLength(2);
  expect(expandedHtml).toContain("wf-ctx-ring");
  expect(expandedHtml).toContain("26%");
  expect(expandedHtml).toContain("41%");
  expect(expandedHtml).toContain("bun test tests/courtyard-regression.test.ts");
  expect(expandedHtml).toContain("src/shaders/courtyardGround.glsl");
  expect(expandedHtml).toContain("run-timeline-collapsed");
  expect(expandedHtml).toContain('data-epic-pause="now"');
  expect(expandedHtml).not.toContain('class="ghost workflow-line-stop"');
  expect(expandedHtml).not.toContain("workflow-record-toggle");

  // Single-wave Pause dispatches workflow-pause mode:"now" and Paused Resume dispatches workflow-resume.
  const pausedRun: WorkflowRun = {
    ...liveRun,
    status: "paused",
    steps: liveRun.steps.map((s) =>
      s.status === "running" ? { ...s, status: "canceled" } : s,
    ),
    epic: {
      ...singleV2Epic,
      status: "paused",
      waves: singleV2Epic.waves.map((w) => ({
        ...w,
        status: "paused",
        tasks: w.tasks.map((task) =>
          task.state === "running" ? { ...task, state: "canceled" } : task,
        ),
        agents: (w.agents ?? []).map((agent) =>
          agent.status === "running" ? { ...agent, status: "canceled" } : agent,
        ),
      })),
      activePause: {
        id: "pause-single-1",
        kind: "user-pause",
        waveIndex: 0,
        waveMilestoneId: "m1",
        reason: "pause-now",
        summary: "Paused by user",
        evidence: [],
        completedWaves: [],
        options: ["resume", "abort"],
        createdAt: 1_500_000,
      },
    },
  };
  const pausedHtml = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <WorkflowLine client={api} run={pausedRun} defaultExpanded />
    </LocaleProvider>,
  );
  // Interrupted/canceled subagent rows stay compact on a paused card instead of
  // elevating into .live boxes.
  expect(pausedHtml).toContain('class="wf-agent-row compact canceled"');
  expect(pausedHtml).not.toContain('class="wf-agent-row live canceled"');
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  const root = createRoot(container as unknown as HTMLElement);
  const unwrapPause = (node: ReactNode): ReactElement | undefined => {
    for (const child of Children.toArray(node)) {
      if (!isValidElement(child)) continue;
      if (
        typeof child.type === "function" &&
        child.type.name === "WorkflowPauseControl"
      )
        return (child.type as (p: unknown) => ReactElement)(child.props);
      const nested = unwrapPause(
        (child.props as { children?: ReactNode }).children,
      );
      if (nested) return nested;
    }
    return undefined;
  };
  let livePauseTree: ReactElement | undefined;
  let pausedResumeTree: ReactElement | undefined;
  function Probe() {
    livePauseTree = unwrapPause(
      WorkflowLine({
        client: api,
        run: liveRun,
        canRecoverWorkflow: () => true,
      }),
    );
    pausedResumeTree = unwrapPause(
      WorkflowLine({
        client: api,
        run: pausedRun,
        canRecoverWorkflow: () => true,
      }),
    );
    return null;
  }
  try {
    await act(async () => root.render(<Probe />));
    const pauseBtn = hostButtons(livePauseTree).find(
      (b) =>
        (b.props as { "data-epic-pause"?: string })["data-epic-pause"] ===
        "now",
    );
    if (!pauseBtn) throw new Error("Single-wave Pause button missing");
    await act(async () =>
      (pauseBtn.props as { onClick(): Promise<void> }).onClick(),
    );
    const resumeBtn = hostButtons(pausedResumeTree).find(
      (b) =>
        (b.props as { className?: string }).className ===
        "ghost workflow-line-resume",
    );
    if (!resumeBtn) throw new Error("Paused Resume button missing");
    await act(async () =>
      (resumeBtn.props as { onClick(): Promise<void> }).onClick(),
    );
    expect(commands).toMatchObject([
      { kind: "workflow-pause", runId: liveRun.id, mode: "now" },
      {
        kind: "workflow-resume",
        runId: pausedRun.id,
        breakerId: "pause-single-1",
        decision: "resume",
      },
    ]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
