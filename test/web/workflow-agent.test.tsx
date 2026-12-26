import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ChatTurn,
  WorkbenchRead,
} from "../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../src/service/contracts/workflow.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { WorkflowAgentView } from "../../web/src/components/workspace/WorkflowAgentView";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { transport } from "./fixtures";

const observed = vi.hoisted(() => ({
  run: null as WorkflowRun | null,
  transcript: null as ChatTurn | null,
  reads: [] as { request: WorkbenchRead | null; interval: number }[],
}));
vi.mock("../../web/src/client/use-workbench", () => ({
  useWorkbench: (
    _client: unknown,
    read: WorkbenchRead | null,
    interval = 0,
  ) => {
    observed.reads.push({ request: read, interval });
    return {
      value:
        read?.kind === "workflow"
          ? { kind: "workflow", response: { type: "run", run: observed.run } }
          : read?.kind === "workflow-transcript"
            ? {
                kind: "workflow-transcript",
                runId: read.id,
                stepId: read.stepId,
                turn: observed.transcript,
              }
            : null,
    };
  },
}));

afterEach(() => {
  observed.run = null;
  observed.transcript = null;
  observed.reads = [];
});

it.each([
  ["en", "rejected", "failed"],
  ["zh", "已拒绝", "失败"],
] as const)(
  "a rejected review keeps its own status without making the workflow successful (%s)",
  (locale, rejected, failed) => {
    const run: WorkflowRun = {
      id: randomUUID(),
      epoch: randomUUID(),
      goal: "Acceptance test coverage",
      status: "failed",
      phase: "finished",
      notice: "Agent review did not approve the candidate.",
      mergedCommit: null,
      humanReviewed: false,
      steps: [
        {
          id: "review",
          childRunId: randomUUID(),
          kind: "review",
          status: "rejected",
          text: "Agent review rejected: missing acceptance test.",
          exitCode: 0,
          truncated: false,
        },
      ],
    };
    observed.run = run;
    const html = renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <WorkflowAgentView
          client={new ServiceClient(transport())}
          agent={{ runId: run.id, stepId: "review", label: "review" }}
          backLabel="Back"
          onBack={() => {}}
          onOpenAgent={() => {}}
        />
      </LocaleProvider>,
    );
    expect(html).toContain(
      `<span class="ep-state rejected">${rejected}</span>`,
    );
    expect(html).toContain(` · ${failed}</p>`);
    expect(html).toContain("Agent review rejected: missing acceptance test.");
    expect(html).not.toContain('class="ep-state failed"');
    expect(html).not.toContain(
      locale === "en" ? "Open workflow details" : "查看执行详情",
    );
    expect(html).not.toContain("execution-deck");
    expect(html).toContain('class="readonly-composer"');
    expect(run.steps[0].exitCode).toBe(0);
  },
);

it.each([
  ["en", "running"],
  ["zh", "running"],
  ["en", "completed"],
  ["zh", "completed"],
  ["en", "failed"],
  ["zh", "failed"],
  ["en", "canceled"],
  ["zh", "canceled"],
] as const)(
  "observed workflow transcript reaches real tool cards independently of reply/workflow outcomes (%s, %s)",
  (locale, status) => {
    const run: WorkflowRun = {
      id: randomUUID(),
      epoch: randomUUID(),
      goal: "fixture",
      status: "running",
      phase: "research",
      notice: "",
      mergedCommit: null,
      humanReviewed: false,
      steps: [
        {
          id: "agent",
          childRunId: randomUUID(),
          kind: "research",
          status,
          text: "",
          exitCode: null,
          truncated: false,
        },
      ],
    };
    observed.run = run;
    observed.transcript = {
      id: run.steps[0].childRunId ?? randomUUID(),
      epoch: run.epoch,
      status,
      notice: "",
      omitted: { thinking: false, media: false, other: false },
      items: [
        {
          id: "answer",
          role: "assistant",
          name: "",
          args: "",
          text: "**Observed** subagent reply",
          error: false,
        },
        ...(["running", "completed", "failed", undefined] as const).map(
          (state, i) => ({
            id: `call-${i}`,
            role: "tool" as const,
            name: `fixture-tool-${i}`,
            args: "{}",
            text: `retained output ${i}`,
            error: state === "failed",
            ...(state ? { state } : {}),
          }),
        ),
      ],
    };
    // These are controlled public observations, not the backend producer.
    // SSR executes WorkflowAgentView -> recordedTurn -> ChatTurnView -> ToolStep.
    const html = renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <WorkflowAgentView
          client={new ServiceClient(transport())}
          agent={{ runId: run.id, stepId: "agent", label: "fixture" }}
          backLabel="Back"
          onBack={() => {}}
          onOpenAgent={() => {}}
        />
      </LocaleProvider>,
    );
    expect(html).toContain("<strong>Observed</strong> subagent reply");
    expect(html.match(/class="toolcall /g)).toHaveLength(4);
    const labels =
      locale === "en"
        ? [
            "Tool call in progress",
            "Tool result recorded",
            "Tool error recorded",
            "No tool result yet",
          ]
        : [
            "工具调用进行中",
            "已记录工具结果",
            "已记录工具错误",
            "暂无工具结果",
          ];
    const classes = [
      status === "running" ? "run" : "idle",
      "ok",
      "err",
      "idle",
    ];
    const cards = html.split('<div class="toolcall ').slice(1);
    cards.forEach((card, i) => {
      expect(card).toMatch(new RegExp(`^${classes[i]}">`));
      expect(card).toContain(`toolcall-name">fixture-tool-${i}</span>`);
      expect(card).toContain(
        `aria-label="${labels[i === 0 && status !== "running" ? 3 : i]}"`,
      );
      expect(card).toContain('aria-expanded="false"');
      expect(card).not.toContain(`retained output ${i}`);
    });
    // A completed/failed tool does not settle the reply or the workflow;
    // conversely a failed/canceled reply cannot erase a recorded tool result.
    expect(html).toContain(`class="ep-state ${status}"`);
    expect(html).toContain(` · ${locale === "en" ? "running" : "运行中"}</p>`);
    if (status === "failed" || status === "canceled")
      expect(html).toContain(`<p class="ep-state ${status}">`);
    expect(
      observed.reads.find((r) => r.request?.kind === "workflow-transcript"),
    ).toEqual({
      request: { kind: "workflow-transcript", id: run.id, stepId: "agent" },
      interval: status === "running" ? 1000 : 0,
    });
    expect(
      observed.reads.some((r) => r.request?.kind === "workflow-detail"),
    ).toBe(false);
  },
);

it("retains transcript and step result access for archived steps when stepsBefore > 0", () => {
  observed.reads.length = 0;
  const archivedRun: WorkflowRun = {
    id: randomUUID(),
    epoch: randomUUID(),
    goal: "Long workflow",
    status: "completed",
    phase: "finished",
    stepsBefore: 12,
    steps: [],
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
  };
  observed.run = archivedRun;
  observed.transcript = {
    id: randomUUID(),
    epoch: archivedRun.epoch,
    transcript: { pages: 10, omitted: 2 },
    status: "completed",
    notice: "",
    omitted: { thinking: false, media: false, other: false },
    items: [
      {
        id: "archived-msg",
        role: "assistant",
        name: "",
        args: "",
        text: "Archived subagent reply",
        error: false,
      },
    ],
  };
  const html = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <WorkflowAgentView
        client={new ServiceClient(transport())}
        agent={{
          runId: archivedRun.id,
          stepId: "archived-step-1",
          label: "Archived step",
        }}
        backLabel="Back"
        onBack={() => {}}
        onOpenAgent={() => {}}
      />
    </LocaleProvider>,
  );
  expect(html).toContain("Archived subagent reply");
  expect(html).toContain("Earlier agent activity");
  expect(html).toContain("Older activity is no longer retained.");
  expect(
    observed.reads.some(
      ({ request }) =>
        request?.kind === "workflow-transcript" && request.page !== undefined,
    ),
  ).toBe(false);
  expect(html).toContain("Read recorded step result");
  expect(
    observed.reads.find((r) => r.request?.kind === "workflow-transcript"),
  ).toEqual({
    request: {
      kind: "workflow-transcript",
      id: archivedRun.id,
      stepId: "archived-step-1",
    },
    interval: 0,
  });
});

it.each([false, true])(
  "keeps sibling switching and Stop without a bottom panel on phones (mobile: %s)",
  (mobile) => {
    const run: WorkflowRun = {
      id: randomUUID(),
      epoch: randomUUID(),
      goal: "Multi-agent run",
      status: "running",
      phase: "implementing",
      notice: "",
      mergedCommit: null,
      humanReviewed: false,
      steps: [
        {
          id: "engineer-11111111-1111-1111-1111-111111111111",
          childRunId: randomUUID(),
          kind: "implementation",
          status: "completed",
          text: "done",
          exitCode: 0,
          truncated: false,
        },
        {
          id: "check-tests",
          kind: "check",
          status: "completed",
          text: "ok",
          exitCode: 0,
          truncated: false,
        },
        {
          id: "verifier-22222222-2222-2222-2222-222222222222",
          childRunId: randomUUID(),
          kind: "review",
          status: "running",
          text: "",
          exitCode: null,
          truncated: false,
        },
      ],
    };
    observed.run = run;
    const html = renderToStaticMarkup(
      <LocaleProvider initial="en">
        <WorkflowAgentView
          client={new ServiceClient(transport())}
          agent={{
            runId: run.id,
            stepId: run.steps[0].id,
            label: "engineer",
          }}
          mobile={mobile}
          canCancelWorkflow={(current) => current === run}
          backLabel="Back"
          onBack={() => {}}
          onOpenAgent={() => {}}
        />
      </LocaleProvider>,
    );
    expect(html).toContain('aria-label="Subagents in this run"');
    expect(
      html.match(/aria-label="Cancel workflow — request stop"/g),
    ).toHaveLength(1);
    if (mobile) {
      expect(html).toContain("Subagent read-only view");
      expect(html).not.toMatch(
        /execution-deck|readonly-composer|deck-shortcut/,
      );
    } else {
      expect(html).not.toContain("execution-deck");
      expect(html).toContain('class="readonly-composer"');
      expect(html).toContain('data-tone="active"');
    }
    expect(html).toContain("engineer");
    expect(html).toContain("verifier");
    expect(html).not.toContain("check-tests");
  },
);
