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
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AmendmentDiff,
  EpicProjection,
  WorkflowAmendmentView,
} from "../../src/service/contracts/epic.ts";
import { decodeWorkbenchResult } from "../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../src/service/contracts/workflow.ts";
import { AmendmentCard } from "../../web/src/components/workspace/workflow/AmendmentCard";
import { CircuitBreakerPanel } from "../../web/src/components/workspace/workflow/CircuitBreakerPanel";
import { EpicWavePanel } from "../../web/src/components/workspace/workflow/EpicWavePanel";
import { LocaleProvider } from "../../web/src/i18n/locale";

const DIGEST = "a".repeat(64);
const DRAFT_DIGEST = "b".repeat(64);

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeContainer() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  vi.stubGlobal("document", { documentElement: { lang: "en" }, title: "" });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    cb();
    return 0;
  });
  return Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  }) as unknown as HTMLElement;
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  acc: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, acc);
    return acc;
  }
  if (!isValidElement(node)) return acc;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) acc.push(el);
  if (el.props && "children" in el.props) {
    Children.forEach(el.props.children as ReactNode, (child) =>
      findElements(child, predicate, acc),
    );
  }
  return acc;
}

function makeEpicRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  const epic: EpicProjection = {
    schema: "cadence-epic/2",
    epicId: "epic-phase3-ui",
    orchestrationMode: "rolling-epic",
    status: "paused",
    currentWave: 1,
    totalWaves: 2,
    contractRevision: 1,
    controlRevision: 4,
    contractDigest: DIGEST,
    agreementDigest: DIGEST,
    activeExecutionId: null,
    breakpoints: [],
    pauseRequest: null,
    activeBreaker: null,
    activePause: {
      id: "pause-w1-abc",
      kind: "user-pause",
      reason: "pause-after-wave",
      waveMilestoneId: "m2",
      waveIndex: 1,
      summary: "Paused before wave 2 per user pause-after-wave request.",
      completedWaves: [0],
      evidence: ["pauseRequest=user"],
      options: ["resume", "rollback-wave", "abort"],
      createdAt: Date.now(),
    },
    pendingDraft: {
      draftDigest: DRAFT_DIGEST,
      file: `pending-${DRAFT_DIGEST}.json`,
      baseRevision: 1,
      baseAgreementDigest: DIGEST,
      summary: "Add wave m3 and custom test check",
      riskLevel: "elevated",
      createdAt: Date.now(),
    },
    limits: {
      maxWaves: 8,
      maxParallel: 2,
      maxTaskRetries: 2,
      maxWaveRetries: 2,
      maxScopeViolations: 2,
      maxVerifierRepairs: 2,
    },
    milestones: [
      { id: "m1", title: "Wave 1", acceptance: "Done", status: "done" },
      { id: "m2", title: "Wave 2", acceptance: "Pending", status: "pending" },
    ],
    waves: [
      {
        index: 0,
        milestoneIds: ["m1"],
        status: "done",
        baseCommit: "1".repeat(40),
        checkpointCommit: "2".repeat(40),
        checkpointRef: "refs/cadence/epics/epic-phase3-ui/wave-0",
        retries: 0,
        tasks: [],
      },
      {
        index: 1,
        milestoneIds: ["m2"],
        status: "pending",
        baseCommit: "2".repeat(40),
        checkpointCommit: null,
        checkpointRef: null,
        retries: 0,
        tasks: [],
      },
    ],
  };
  return {
    id: randomUUID(),
    epoch: randomUUID(),
    goal: "Build multi-wave Epic",
    status: "paused",
    phase: "finished",
    stage: "Prepare",
    steps: [],
    notice: "",
    mergedCommit: "2".repeat(40),
    humanReviewed: false,
    epic,
    ...overrides,
  };
}

const SPEC = `Keep all of this:\n${"a".repeat(16_384)}\nFinal condition.`;
const COMMAND = `bun run lint ${" ".repeat(256)}--report failures`;

function makeElevatedDiff(): AmendmentDiff {
  return {
    milestoneChanges: [
      {
        id: "m2",
        op: "update",
        title: "Wave 2 updated",
        changedFields: ["acceptance", "dependsOn"],
        beforeIndex: 1,
        afterIndex: 2,
      },
      {
        id: "m2",
        op: "move",
        title: "Wave 2 updated",
        beforeIndex: 1,
        afterIndex: 2,
      },
      { id: "m3", op: "insert", title: "Wave 3", afterIndex: 1 },
    ],
    changedTopFields: [
      "goal",
      "globalSpec",
      "nonGoals",
      "checks",
      "installs",
      "limits",
    ],
    checksAdded: [{ name: "lint-fast", command: COMMAND }],
    checksRemoved: ["legacy-check"],
    checksModified: [
      { name: "integration", command: "bun test --integration" },
    ],
    installsChanged: { from: false, to: true },
    limitsDelta: { maxWaves: { from: 2, to: 3 } },
    invalidatesCurrentSeal: true,
    sealInvalidationReasons: [
      'Current sealed wave "m2" specification changed.',
    ],
    riskLevel: "elevated",
    riskReasons: [
      'Adds executable check "lint-fast": bun run lint',
      "Authorizes package installation commands (policy.installs: true)",
      "Raises limit maxWaves: 2 -> 3",
    ],
  };
}

function amendment(run: WorkflowRun, goal = "Deliver a safer client") {
  const pending = run.epic?.pendingDraft;
  if (!pending) throw new Error("expected pendingDraft");
  const diff = makeElevatedDiff();
  const result = decodeWorkbenchResult({
    kind: "workflow-amendment",
    runId: run.id,
    amendment: {
      pending,
      summary: pending.summary,
      createdAt: pending.createdAt,
      baseRevision: pending.baseRevision,
      baseAgreementDigest: pending.baseAgreementDigest,
      baseContractDigest: DIGEST,
      proposedContractDigest: "c".repeat(64),
      proposedAgreementDigest: "d".repeat(64),
      diff,
      details: {
        goal,
        globalSpec: SPEC,
        nonGoals: ["Never publish a package", "No account migration"],
        milestones: [
          {
            id: "m2",
            title: "Wave 2 updated",
            acceptance: "Verify the fallback after migration",
            dependsOn: ["m1", "m3"],
          },
          { id: "m3", title: "Wave 3", acceptance: "Save the account index" },
        ],
        checks: [
          diff.checksAdded[0],
          {
            ...diff.checksModified[0],
            timeoutMs: 45678,
            tier: "heavy",
            scope: "integration-only",
            exclusive: true,
            resourceLock: "db-port",
            outputAssertions: {
              mustMatch: ["completed$"],
              mustNotMatch: ["skipped"],
            },
          },
        ],
      },
    } satisfies WorkflowAmendmentView,
  });
  if (result.kind !== "workflow-amendment") throw new Error("unexpected read");
  return result.amendment;
}

describe("Phase 3 WebUI: AmendmentCard, neutral Pause panel, and Epic pause/breakpoint controls", () => {
  it("renders elevated Owner diff & permission impacts and confirms Apply & Resume in a single click without secondary popup", async () => {
    const run = makeEpicRun();
    const amendView = amendment(run);
    const reader = {
      workbenchRead: vi.fn().mockResolvedValue({
        kind: "ok",
        value: {
          kind: "workflow-amendment",
          runId: run.id,
          amendment: amendView,
        },
      }),
    };
    const workbenchCommand = vi.fn().mockResolvedValue({
      kind: "ok",
      value: {
        kind: "workflow",
        commandId: randomUUID(),
        response: { type: "run", run: { ...run, status: "running" } },
        receipt: {
          commandId: randomUUID(),
          requestDigest: DIGEST,
          action: "amend-apply",
          appliedControlRevision: 5,
          appliedContractRevision: 2,
          resumeStatus: "admitted",
          committedAt: Date.now(),
        },
      },
    });
    const onChanged = vi.fn();

    let tree: ReactNode = null;
    function Probe() {
      tree = AmendmentCard({
        run,
        reader: reader as never,
        client: { workbenchCommand } as never,
        onChanged,
      });
      return null;
    }

    const root = createRoot(makeContainer());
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

    const html = renderToStaticMarkup(
      <LocaleProvider initial="en">{tree}</LocaleProvider>,
    );
    expect(html).toContain("Elevated permissions");
    expect(html).toContain("lint-fast");
    expect(html).toContain(COMMAND);
    expect(html).toContain(SPEC);
    expect(html).toContain("Deliver a safer client");
    expect(html).toContain("Never publish a package");
    expect(html).toContain("No account migration");
    expect(html).toContain("Verify the fallback after migration");
    expect(html).toContain("Save the account index");
    expect(html).toContain("m1, m3");
    expect(html).toContain("W2 → W3");
    expect(html).toContain("legacy-check");
    expect(html).toContain("bun test --integration");
    expect(html).toContain("45678");
    expect(html).toContain("heavy");
    expect(html).toContain("integration-only");
    expect(html).toContain("exclusive&quot;: true");
    expect(html).toContain("db-port");
    expect(html).toContain("completed$");
    expect(html).toContain("skipped");
    expect(html).toContain("false → true");
    expect(html).toContain("Current wave candidate will be discarded");

    const applyBtn = findElements(
      tree,
      (el) =>
        el.type === "button" &&
        el.props["data-amend-decision"] === "apply-and-resume",
    )[0];
    expect(applyBtn).toBeTruthy();

    // Single click dispatches immediately — NO secondary popup!
    await act(async () => {
      await (applyBtn.props.onClick as () => Promise<void>)();
    });
    expect(workbenchCommand).toHaveBeenCalledTimes(1);
    expect(workbenchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "workflow-amend-decision",
        runId: run.id,
        draftDigest: DRAFT_DIGEST,
        decision: "apply-and-resume",
        controlRevision: 4,
      }),
    );
    expect(onChanged).toHaveBeenCalledTimes(1);
    await act(async () => {
      root.unmount();
    });
  });

  it("retires an old approval synchronously and reloads by full draft identity without a parent refresh", async () => {
    const runA = makeEpicRun();
    const runB = structuredClone(runA);
    const pendingB = runB.epic?.pendingDraft;
    if (!pendingB) throw new Error("expected pendingDraft");
    pendingB.draftDigest = `${DRAFT_DIGEST.slice(0, -1)}e`;
    pendingB.file = `pending-${pendingB.draftDigest}.json`;
    const a = amendment(runA, "Only authorize A");
    const b = amendment(runB, "Only authorize B");
    if (!b.details) throw new Error("expected draft details");
    const reads: ((reply: unknown) => void)[] = [];
    const reader = {
      workbenchRead: vi.fn(
        () => new Promise<unknown>((resolve) => reads.push(resolve)),
      ),
    };
    const client = {
      workbenchCommand: vi.fn().mockResolvedValue({
        kind: "ok",
        value: { kind: "workflow", commandId: randomUUID() },
      }),
    };
    let tree: ReactNode = null;
    function Probe({ run }: { run: WorkflowRun }) {
      tree = AmendmentCard({ run, reader: reader as never, client });
      return null;
    }
    const root = createRoot(makeContainer());
    const draw = (run: WorkflowRun) =>
      act(async () => {
        root.render(
          <LocaleProvider initial="en">
            <Probe run={run} />
          </LocaleProvider>,
        );
      });
    const button = (decision: string) =>
      findElements(
        tree,
        (el) => el.props["data-amend-decision"] === decision,
      )[0].props;
    const html = () => renderToStaticMarkup(<>{tree}</>);
    const settle = (view: WorkflowAmendmentView, runId = runA.id) =>
      act(async () => {
        const resolve = reads.shift();
        if (!resolve) throw new Error("no pending amendment read");
        resolve({
          kind: "ok",
          value: { kind: "workflow-amendment", runId, amendment: view },
        });
      });
    const refresh = () =>
      act(async () => {
        const retry = findElements(
          tree,
          (el) => el.props.children === "Refresh",
        );
        (retry[0].props.onClick as () => void)();
      });
    await draw(runA);
    expect(button("apply").disabled).toBe(true);
    expect(button("apply-and-resume").disabled).toBe(true);
    await (button("apply").onClick as () => Promise<void>)();
    await settle(a);
    expect(html()).toContain("Only authorize A");
    const savedClick = button("apply").onClick as () => Promise<void>;
    expect(button("apply").disabled).toBe(false);
    await draw(runB);
    expect(html()).not.toContain("Only authorize A");
    expect(button("apply").disabled).toBe(true);
    await savedClick();
    expect(client.workbenchCommand).not.toHaveBeenCalled();
    // The other tab can be ahead of or behind the observed run, or dismiss it.
    await settle(a);
    expect(html()).not.toContain("Only authorize A");
    expect(button("apply").disabled).toBe(true);
    await refresh();
    await settle(b, randomUUID());
    expect(button("apply").disabled).toBe(true);
    await refresh();
    await settle({ ...b, baseRevision: 2 });
    expect(button("apply").disabled).toBe(true);
    await refresh();
    await settle({ pending: null });
    expect(button("apply").disabled).toBe(true);
    await refresh();
    await settle({ ...b, details: { ...b.details, checks: [] } });
    expect(button("apply").disabled).toBe(true);
    // A slow response for a retired attachment must not replace a settled B.
    await draw(runA);
    await draw(runB);
    reads.reverse();
    await settle(b);
    await settle(a);
    expect(html()).toContain("Only authorize B");
    expect(button("apply").disabled).toBe(false);
    await savedClick();
    await act(async () => {
      await (button("apply").onClick as () => Promise<void>)();
    });
    expect(client.workbenchCommand).toHaveBeenCalledTimes(1);
    expect(client.workbenchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        draftDigest: pendingB.draftDigest,
        decision: "apply",
      }),
    );
    await act(async () => root.unmount());
  });

  it("shows decoupled resume error when Apply & Resume commits revision but resume fails, and stays readonly when offline", async () => {
    const run = makeEpicRun();
    const amendView = amendment(run);
    const reader = {
      workbenchRead: vi.fn().mockResolvedValue({
        kind: "ok",
        value: {
          kind: "workflow-amendment",
          runId: run.id,
          amendment: amendView,
        },
      }),
    };
    const workbenchCommand = vi.fn().mockResolvedValue({
      kind: "ok",
      value: {
        kind: "workflow",
        commandId: randomUUID(),
        response: { type: "run", run },
        receipt: {
          commandId: randomUUID(),
          requestDigest: DIGEST,
          action: "amend-apply",
          appliedControlRevision: 5,
          appliedContractRevision: 2,
          resumeStatus: "not-started",
          resumeError: "Return to original target branch before resuming.",
          committedAt: Date.now(),
        },
      },
    });

    let tree: ReactNode = null;
    function Probe({ online }: { online: boolean }) {
      tree = AmendmentCard({
        run,
        reader: reader as never,
        ...(online ? { client: { workbenchCommand } as never } : {}),
      });
      return null;
    }

    const root = createRoot(makeContainer());
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe online />
        </LocaleProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const applyBtn = findElements(
      tree,
      (el) =>
        el.type === "button" &&
        el.props["data-amend-decision"] === "apply-and-resume",
    )[0];
    await act(async () => {
      await (applyBtn.props.onClick as () => Promise<void>)();
    });
    const afterFailHtml = renderToStaticMarkup(
      <LocaleProvider initial="en">{tree}</LocaleProvider>,
    );
    expect(afterFailHtml).toContain(
      "Return to original target branch before resuming.",
    );

    // Offline stopped-owner readonly view: renders diff without action buttons.
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe online={false} />
        </LocaleProvider>,
      );
    });
    expect(
      findElements(
        tree,
        (el) =>
          el.type === "button" && el.props["data-amend-decision"] !== undefined,
      ),
    ).toHaveLength(0);
    await act(async () => {
      root.unmount();
    });
  });

  it("renders neutral styling for user-pause and disables plain Resume while pendingDraft exists", () => {
    const run = makeEpicRun();
    const html = renderToStaticMarkup(
      <LocaleProvider initial="en">
        <CircuitBreakerPanel
          run={run}
          client={{ workbenchCommand: vi.fn() } as never}
        />
      </LocaleProvider>,
    );
    expect(html).toContain('data-pause-kind="user-pause"');
    expect(html).toContain("epic-pause-neutral");
    expect(html).toContain("Paused before Wave 2");
    expect(html).toContain(
      "Confirm or dismiss the pending plan amendment above before resuming.",
    );
    // Resume button disabled while pendingDraft is present; Abort stays enabled.
    expect(html).toMatch(/disabled=""[^>]*data-breaker-decision="resume"/);
    expect(html).not.toMatch(/disabled=""[^>]*data-breaker-decision="abort"/);
  });

  it("dispatches Pause after wave and per-wave Breakpoint toggle from EpicWavePanel", async () => {
    const execId = randomUUID();
    const base = makeEpicRun();
    const baseEpic = base.epic;
    if (!baseEpic) throw new Error("expected epic");
    const runningRun = makeEpicRun({
      status: "running",
      phase: "implementing",
      epic: {
        ...baseEpic,
        status: "active",
        activePause: null,
        pendingDraft: null,
        activeExecutionId: execId,
        currentWave: 0,
        waves: [
          {
            ...baseEpic.waves[0],
            status: "executing",
            checkpointCommit: null,
            checkpointRef: null,
          },
          baseEpic.waves[1],
        ],
      },
    });
    const workbenchCommand = vi.fn().mockResolvedValue({
      kind: "ok",
      value: {
        kind: "workflow",
        commandId: randomUUID(),
        response: { type: "run", run: runningRun },
      },
    });

    let tree: ReactNode = null;
    function Probe() {
      tree = EpicWavePanel({
        run: runningRun,
        client: { workbenchCommand } as never,
      });
      return null;
    }

    const root = createRoot(makeContainer());
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      );
    });

    const pauseBtn = findElements(
      tree,
      (el) =>
        el.type === "button" && el.props["data-epic-pause"] === "after-wave",
    )[0];
    expect(pauseBtn).toBeTruthy();
    await act(async () => {
      await (pauseBtn.props.onClick as () => Promise<void>)();
    });
    expect(workbenchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "workflow-pause",
        runId: runningRun.id,
        mode: "after-wave",
        executionId: execId,
        controlRevision: 4,
      }),
    );

    // Jump to Wave 2 (`m2`) so it expands, then click its breakpoint toggle!
    const seg2 = findElements(
      tree,
      (el) => el.type === "button" && el.props["data-wave-segment"] === 1,
    )[0];
    expect(seg2).toBeTruthy();
    await act(async () => {
      (seg2.props.onClick as () => void)();
    });
    const bpBtn = findElements(
      tree,
      (el) =>
        el.type === "button" && el.props["data-breakpoint-toggle"] === "m2",
    )[0];
    expect(bpBtn).toBeTruthy();
    await act(async () => {
      await (bpBtn.props.onClick as () => Promise<void>)();
    });
    expect(workbenchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "workflow-breakpoints",
        runId: runningRun.id,
        breakpoints: ["m2"],
        controlRevision: 4,
      }),
    );

    // Click "Pause now" button and verify mode: "now" dispatch
    const pauseNowBtn = findElements(
      tree,
      (el) => el.type === "button" && el.props["data-epic-pause"] === "now",
    )[0];
    expect(pauseNowBtn).toBeTruthy();
    await act(async () => {
      await (pauseNowBtn.props.onClick as () => Promise<void>)();
    });
    expect(workbenchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "workflow-pause",
        runId: runningRun.id,
        mode: "now",
        executionId: execId,
        controlRevision: 4,
      }),
    );
    await act(async () => {
      root.unmount();
    });

    // When pauseRequest.mode === "now" is settling, show disabled Pausing… indicator
    const settlingRun = makeEpicRun({
      status: "running",
      epic: {
        ...runningRun.epic!,
        pauseRequest: {
          mode: "now",
          executionId: execId,
          requestedAt: Date.now(),
          commandId: randomUUID(),
          settling: true,
        },
      },
    });
    let settlingTree: ReactNode = null;
    function SettlingProbe() {
      settlingTree = EpicWavePanel({
        run: settlingRun,
        client: { workbenchCommand } as never,
      });
      return null;
    }
    const root2 = createRoot(makeContainer());
    await act(async () => {
      root2.render(
        <LocaleProvider initial="en">
          <SettlingProbe />
        </LocaleProvider>,
      );
    });
    const settlingBtn = findElements(
      settlingTree,
      (el) =>
        el.type === "button" && el.props["data-epic-pause"] === "settling",
    )[0];
    expect(settlingBtn).toBeTruthy();
    expect(settlingBtn.props.disabled).toBe(true);
    await act(async () => {
      root2.unmount();
    });
  });
});
