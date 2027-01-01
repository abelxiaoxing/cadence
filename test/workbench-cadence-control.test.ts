import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  ContractError,
  type ErrorCode,
} from "../src/service/contracts/core.ts";
import {
  decodeDesign,
  designMessage,
  designSummary,
  newDesign,
  reviseDesign,
} from "../src/service/contracts/design.ts";
import {
  decodeWorkbenchResult,
  type WorkbenchCommand,
  type WorkbenchResult,
} from "../src/service/contracts/workbench.ts";
import {
  clipUnits,
  type ImageGrant,
  type WorkflowProposal,
  type WorkflowRun,
} from "../src/service/contracts/workflow.ts";
import {
  BROWSER_COORDINATOR_INSTRUCTIONS,
  buildCoordinatorContext,
  COORDINATOR_CONTEXT_BYTES,
  ConversationWorkflow,
} from "../src/service/conversation-workflow.ts";
import {
  type ConversationControl,
  Conversations,
} from "../src/service/conversations.ts";
import type { ServiceCoordination } from "../src/service/coordination.ts";
import { OwnerModelChoice } from "../src/service/model-choice.ts";
import {
  deriveDeliveryRunId,
  hash,
  PrivateFiles,
} from "../src/service/private-files.ts";
import { Workbench } from "../src/service/workbench.ts";
import { WorkbenchFiles } from "../src/service/workbench-files.ts";
import { UnacceptedConversationCommand } from "../src/service/workbench-send-refusal.ts";
import { workflowResultDetail } from "../src/service/workflow-result.ts";
import type { Workflows } from "../src/service/workflows.ts";
import { ServiceClient } from "../src/service-client.ts";
import {
  canonicalJson,
  decodeWorkerPublicRequest,
  LIMITS,
} from "../src/worker-public.ts";
import { designQuestionsFixture } from "./helpers/design-questions.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";
import { designPlan, plan } from "./helpers/workflow-plan.ts";

// Unit seam for control-record ordering/projection only. Real SDK turns,
// workflow execution and HTTP effect reporting are covered by generated-owner tests.
type Send = Extract<WorkbenchCommand, { kind: "cadence-send" }>;
const caller = {
  attachmentId: randomUUID(),
  authority: "browser" as const,
  accessGeneration: 1,
};
function fixture(
  joinResearch: (run: WorkflowRun) => Promise<void> = async () => {},
  project: {
    cwd?: string;
    secrets?: () => readonly string[];
    continuation?: WorkflowProposal["continuation"];
  } = {},
) {
  const namespace = mkdtempSync(join(tmpdir(), "cadence-control-"));
  const directory = join(namespace, "service-v1");
  const files = new PrivateFiles(namespace);
  const epoch = randomUUID();
  const model = {
    epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
  };
  const owner = {
    state: "idle" as "idle" | "quarantined",
    lease: { assert() {}, registration: { epoch } },
    quarantine() {
      owner.state = "quarantined";
    },
  };
  const links = new Set<string>();
  const turns = new Map<string, string[]>();
  // The Pi leaf is an entry ID, not a Cadence send command ID.
  const leaves = new Map<string, string>();
  const parents = new Map<string, string | null>();
  const sources = new Map<string, string>();
  const deliveries = new Map<
    string,
    {
      commandId: string;
      user: string;
      source: string;
      session: string;
    }
  >();
  const leaf = (id: string) => leaves.get(id) ?? null;
  const receipts = new Set<string>();
  const controls = new Map<string, ConversationControl>();
  const live = new Set<string>();
  const proposals = new Map<string, WorkflowProposal>();
  const grants = new Map<string, ImageGrant>();
  let hasTurnCalls = 0;
  let ioFault: string | undefined;
  const conversations = {
    controlBound: (id: string) => {
      if (ioFault)
        throw Object.assign(new Error(`${ioFault} (simulated)`), {
          code: ioFault,
        });
      return links.has(id);
    },
    controlKey: (id: string) => (links.has(id) ? "bound" : "absent"),
    bindControl: (id: string) => links.add(id),
    hasCommand: (id: string, turn: string) => {
      ++hasTurnCalls;
      return turns.get(id)?.includes(turn) ?? false;
    },
    attempted: (_id: string, commandId: string) => receipts.has(commandId),
    receipt: (input: { commandId: string }) =>
      receipts.has(input.commandId)
        ? { kind: "accepted", commandId: input.commandId }
        : undefined,
    send(
      input: { commandId: string; conversationId: string; head: string | null },
      control: ConversationControl | undefined,
      beforeAccept?: () => void,
      _claimImages?: unknown,
      afterAccept?: () => void,
    ) {
      beforeAccept?.();
      // The real owner records the turn before the control state commits.
      turns.set(input.conversationId, [
        ...(turns.get(input.conversationId) ?? []),
        input.commandId,
      ]);
      const user = input.commandId.slice(0, 8);
      parents.set(user, input.head);
      leaves.set(input.conversationId, user);
      receipts.add(input.commandId);
      const source = sources.get(input.conversationId) ?? randomUUID();
      sources.set(input.conversationId, source);
      deliveries.set(input.commandId, {
        commandId: input.commandId,
        user,
        session: input.conversationId,
        source,
      });
      control?.accept();
      afterAccept?.();
      if (control) {
        controls.set(input.commandId, control);
        live.add(input.commandId);
      }
      return { kind: "accepted", commandId: input.commandId };
    },
    latestRun: (id: string) => {
      const commandId = turns.get(id)?.at(-1);
      return commandId ? { commandId, settled: !live.has(commandId) } : null;
    },
  };
  const runs = new Map<string, WorkflowRun>();
  const results = new Map<
    string,
    { text: string; output: string; truncated: boolean }
  >();
  const transcripts = new Map<string, WorkbenchResult>();
  const detailReads: string[] = [];
  const active: WorkflowRun[] = [];
  /** Investigation identities the owner holds an answer under. */
  const recorded = new Set<string>();
  let refuseDeliver: ErrorCode | undefined;
  const run = (id: string, phase: WorkflowRun["phase"]): WorkflowRun => ({
    id,
    epoch,
    goal: "g",
    status: "running",
    phase,
    steps: [],
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
  });
  const workflows = {
    proposal: (id: string) => proposals.get(id),
    transcript(runId: string, stepId: string, _page?: number): WorkbenchResult {
      const existing = transcripts.get(stepId);
      if (existing) return existing;
      if (!runs.get(runId)?.steps.some((step) => step.id === stepId))
        throw new ContractError("unavailable");
      return {
        kind: "workflow-transcript",
        runId,
        stepId,
        turn: null,
      };
    },
    detail(
      runId: string,
      stepId: string,
      page?: number,
      pageSize?: number,
    ): WorkbenchResult {
      detailReads.push(runId);
      const result = results.get(stepId);
      if (!runs.get(runId)?.steps.some((step) => step.id === stepId) || !result)
        throw new ContractError("unavailable");
      const full = workflowResultDetail(
        { stepId, result },
        project.secrets?.() ?? [],
      );
      if (page === undefined && pageSize === undefined) {
        return {
          kind: "file",
          path: `workflow/${runId}/${stepId}`,
          ...full,
        };
      }
      const size = pageSize ?? 8192;
      const requested = page ?? 1;
      const pages: string[] = [];
      let offset = 0;
      while (offset < full.text.length) {
        const slice = clipUnits(full.text.slice(offset), size);
        pages.push(slice);
        offset += slice.length;
      }
      const totalPages = Math.max(1, pages.length);
      if (requested < 1 || requested > totalPages)
        throw new ContractError("unavailable");
      return {
        kind: "file",
        path: `workflow/${runId}/${stepId}`,
        text: pages[requested - 1] ?? "",
        limited: full.limited || requested < totalPages,
        page: requested,
        totalPages,
      };
    },
    view(id: string): WorkbenchResult {
      const r = runs.get(id);
      if (!r) throw new ContractError("unavailable");
      return {
        kind: "workflow",
        commandId: null,
        response: { type: "run", run: r },
      };
    },
    activeRuns: () => ({ kind: "workflow-active" as const, runs: active }),
    investigationSummary: (investigation: string) => ({
      investigation,
      answer: "retained fixture",
    }),
    investigated: (id: string) => recorded.has(id),
    join: async (id: string) => {
      const run = runs.get(id)!;
      await joinResearch(run);
      for (const step of run.steps)
        if (step.investigation) recorded.add(step.investigation);
    },
    command(commandId, _epoch, r, options = {}): WorkbenchResult {
      if (r.action === "cancel") return workflows.view(r.runId);
      if (r.action === "deliver") {
        if (!("goal" in r.plan) && !project.continuation)
          throw Error("Expected a full plan");
        if (refuseDeliver) throw new ContractError(refuseDeliver);
        const existing = runs.get(commandId);
        if (existing)
          return {
            kind: "workflow",
            commandId,
            response: { type: "run", run: existing },
          };
        const proposal: WorkflowProposal = {
          id: commandId,
          epoch,
          digest: hash(JSON.stringify(r.plan)),
          observation: hash("observation"),
          model,
          plan:
            "goal" in r.plan
              ? r.plan
              : { ...plan(), continueFrom: r.plan.continueFrom },
          ...(project.continuation
            ? { continuation: project.continuation }
            : {}),
          cwd: "/project",
        };
        proposals.set(commandId, proposal);
        if (r.imageGrant) grants.set(commandId, r.imageGrant);
        options.beforeAdmission?.();
      }
      const created = run(
        commandId,
        r.action === "research" ? "research" : "implementing",
      );
      runs.set(commandId, created);
      return {
        kind: "workflow",
        commandId,
        response: { type: "run", run: created },
      };
    },
  } satisfies Pick<Workflows, "command"> & Record<string, unknown>;
  const cw = new ConversationWorkflow({
    coordination: { directory, files },
    owner,
    choice: { snapshot: () => ({ version: model, selected: null }) },
    conversations: {
      ...conversations,
      records: {
        assertSupported() {},
        controlBound: conversations.controlBound,
        controlKey: conversations.controlKey,
        hasCommand: conversations.hasCommand,
        latestRun: conversations.latestRun,
        branchContains: (_id: string, leaf: string | null, entry: string) => {
          let cur = leaf;
          while (cur) {
            if (cur === entry) return true;
            cur = parents.get(cur) ?? null;
          }
          return false;
        },
        liveFor: (id: string) => {
          const commandId = turns.get(id)?.at(-1);
          return commandId && live.has(commandId) ? { commandId } : undefined;
        },
      },
    },
    workflows,
    secrets: project.secrets ?? (() => []),
    ...(project.cwd
      ? {
          cwd: project.cwd,
          files: new WorkbenchFiles(
            project.cwd,
            [],
            project.secrets ?? (() => []),
          ),
        }
      : {}),
  } as unknown as ConstructorParameters<typeof ConversationWorkflow>[0]);
  const root = join(directory, "conversation-workflows-v1");
  const send = (
    id: string,
    intent: Send["intent"] = "message",
    text = "hello",
    head = leaf(id),
  ) => {
    const commandId = randomUUID();
    cw.send({
      kind: "cadence-send",
      commandId,
      conversationId: id,
      head,
      text,
      model,
      revision: cw.records.state(id).revision,
      intent,
    });
    return commandId;
  };
  const tool = async (
    turn: string,
    name: string,
    args: unknown,
    signal = new AbortController().signal,
  ) => {
    const value = (await controls
      .get(turn)!
      .onTool(name, args, signal, () => deliveries.get(turn))) as Record<
      string,
      unknown
    >;
    if (name === "cadence_design" && typeof value.designId === "string") {
      const entry = randomUUID().slice(0, 8);
      const session = deliveries.get(turn)!.session;
      parents.set(entry, leaf(session));
      leaves.set(session, entry);
    }
    return value;
  };
  const settle = async (turn: string) => {
    await controls.get(turn)?.settle();
    live.delete(turn);
  };
  return {
    cw,
    proposals,
    grants,
    model,
    root,
    files,
    owner,
    links,
    turns,
    leaves,
    parents,
    deliveries,
    live,
    runs,
    results,
    transcripts,
    detailReads,
    active,
    recorded,
    run,
    send,
    tool,
    settle,
    conversations,
    controls,
    instructions: (turn: string) => controls.get(turn)?.instructions ?? "",
    context: (
      turn: string,
      execution: { cwd: string; checkoutRoot: string } = {
        cwd: project.cwd ?? "/fixture/project",
        checkoutRoot: project.cwd ?? "/fixture/project",
      },
    ) => controls.get(turn)?.context?.(execution) ?? "",
    hasTurnCalls: () => hasTurnCalls,
    ioFault(code?: string) {
      ioFault = code;
    },
    refuseDeliver(code?: ErrorCode) {
      refuseDeliver = code;
    },
  };
}
function planWithoutIds(agreement = plan()) {
  const { investigations: _omitted, ...args } = agreement;
  return args;
}
const question = { goal: "g", questions: ["q"] };
function recordedStep(
  investigation: string,
  index = 1,
): WorkflowRun["steps"][number] {
  return {
    id: `research-${index}-${randomUUID()}`,
    investigation,
    kind: "research",
    status: "completed",
    text: "recorded answer",
    exitCode: 0,
    truncated: false,
  };
}
it("projects at most four whole recorded research IDs across recent finished runs", () => {
  const f = fixture();
  const ids = Array.from({ length: 6 }, () => randomUUID());
  const recent = [0, 2, 4].map((i) => ({
    ...f.run(randomUUID(), "finished"),
    status: "completed" as const,
    goal: "汉".repeat(900),
    steps: [recordedStep(ids[i]), recordedStep(ids[i + 1], 2)],
  }));
  const context = buildCoordinatorContext({
    runs: recent.map((r) => r.id),
    proposal: null,
    recent,
  });
  expect(Buffer.byteLength(context)).toBeLessThanOrEqual(2048);
  expect(ids.filter((id) => context.includes(id))).toEqual(ids.slice(2));
  expect(context).toContain("investigations");
  expect(() =>
    JSON.parse(context.slice(context.lastIndexOf("): [") + 3)),
  ).not.toThrow();
});
function plant(root: string, id: string, state: unknown) {
  mkdirSync(join(root, id), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(root, id, "state.json"),
    typeof state === "string"
      ? state
      : JSON.stringify({ schema: "cadence-conversation-workflow/1", state }),
    { mode: 0o600 },
  );
}
const snapshot = (root: string) =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => [
      join(e.parentPath, e.name),
      readFileSync(join(e.parentPath, e.name), "utf8"),
    ]);

it("a coordinator cannot change a run model or save workflow defaults through its worker tool bridge", async () => {
  const f = fixture();
  const turn = f.send(randomUUID(), "enter", "/cadence");
  for (const name of ["workflow-role-change", "workflow-role-save"])
    await expect(
      f.tool(turn, name, {
        role: "implementation",
        runId: randomUUID(),
        confirmed: true,
        choice: null,
      }),
    ).rejects.toThrow("invalid");
  expect(f.runs.size).toBe(0);
});

it("one unusable control record degrades only its conversation and is never repaired", async () => {
  const f = fixture();
  const good = randomUUID();
  const turn = f.send(good, "enter", "/cadence");
  await f.settle(turn);
  const dangling = randomUUID(),
    unbound = randomUUID(),
    corrupt = randomUUID(),
    linkOnly = randomUUID();
  const runId = randomUUID();
  f.runs.set(runId, f.run(runId, "implementing"));
  f.active.push(f.runs.get(runId) as WorkflowRun);
  // A partial control record never authorizes execution.
  for (const id of [dangling, corrupt, linkOnly]) f.links.add(id);
  plant(f.root, dangling, {
    id: dangling,
    revision: 3,
    enabled: true,
    head: randomUUID(),
    proposal: null,
    runs: [runId],
  });
  plant(f.root, unbound, { ...f.cw.records.state(good), id: unbound });
  plant(f.root, corrupt, "{");
  writeFileSync(join(f.root, "not-a-record.txt"), "junk", { mode: 0o600 });
  const before = snapshot(f.root);
  for (const id of [dangling, unbound, corrupt, linkOnly]) {
    const state = f.cw.records.state(id);
    expect(state.notice, id).toBeTruthy();
    expect(state).toMatchObject({ enabled: true });
    expect(f.cw.records.observe(id).notice).toBeTruthy();
    expect(() =>
      f.cw.send({
        kind: "cadence-send",
        commandId: randomUUID(),
        conversationId: id,
        head: null,
        text: "x",
        model: f.model,
        revision: state.revision,
        intent: "message",
      }),
    ).toThrow("corrupt-selected");
  }
  // Unrelated conversation state remains readable without a history link scan.
  expect(f.cw.records.state(good)).toMatchObject({ enabled: true, head: turn });
  expect(f.cw.records.state(good).notice).toBeUndefined();
  expect(snapshot(f.root)).toEqual(before);
  // A projection notice is never accepted back as retained state.
  plant(f.root, unbound, {
    ...f.cw.records.state(good),
    id: unbound,
    notice: "forged",
  });
  f.links.add(unbound);
  expect(f.cw.records.state(unbound).notice).not.toBe("forged");
});

it("direct delivery starts cleanly after validation self-correction and another conversation's workflow does not block research", async () => {
  const f = fixture();
  const id = randomUUID();
  let turn = f.send(id, "enter", "/cadence deliver");
  const implementation = randomUUID();
  f.runs.set(implementation, f.run(implementation, "implementing"));
  f.active.push(f.runs.get(implementation) as WorkflowRun);
  const concurrent = await f.tool(turn, "cadence_research", {
    goal: "g",
    questions: ["q"],
  });
  expect(concurrent).toMatchObject({
    id: expect.any(String),
    status: "running",
  });
  const invalid = await f.tool(turn, "cadence_deliver", {
    ...plan(),
    checks: [],
  });
  expect(invalid).toMatchObject({ refused: "invalid-plan" });
  expect(invalid.notice).toMatch(/^checks: needs at least one/u);
  expect(invalid.notice).toContain("call cadence_deliver again in this turn");
  const repeated = await f.tool(turn, "cadence_deliver", {
    ...plan(),
    checks: [],
  });
  expect(repeated.notice).toMatch(/unchanged.*checks:/i);
  expect(invalid.notice).not.toMatch(/byte limit|trim redundant wording/u);
  // Self-corrected delivery succeeds in the same turn and records its run.
  const started = await f.tool(turn, "cadence_deliver", plan());
  expect(started).toMatchObject({ runId: deriveDeliveryRunId(turn) });
  // Second cadence_deliver in the same turn is refused (single delivery per message).
  expect(await f.tool(turn, "cadence_deliver", plan())).toMatchObject({
    refused: "conflict",
  });
  await f.settle(turn);
  expect(f.cw.records.state(id).runs).toContain(started.runId);
  // Independent investigations can also overlap.
  f.active.splice(0, 1, f.run(randomUUID(), "research"));
  turn = f.send(id, "message", "what does task b do?");
  const research = await f.tool(turn, "cadence_research", {
    goal: "g",
    questions: ["q"],
  });
  expect(research).toMatchObject({
    id: expect.any(String),
    questions: [{ question: 1, status: "not-asked" }],
  });
  expect(f.cw.records.state(id).runs).toHaveLength(3);
  await f.settle(turn);
  f.send(id, "exit", "exit cadence");
  expect(f.cw.records.state(id)).toMatchObject({ enabled: false });
});

it("binds image permission only to the browser Send whose delivery was claimed", async () => {
  const f = fixture();
  const id = randomUUID();
  const marker = "[cadence-image codex/gpt-image-2.6-sunburst openai-images]";
  const imageModel = {
    provider: "codex",
    model: "gpt-image-2.6-sunburst",
    api: "openai-images",
  };
  const turn = f.send(id, "enter", `/cadence ${marker}\nDraw`);
  expect(
    await f.tool(turn, "cadence_deliver", { ...plan(), imageModel }),
  ).toMatchObject({ refused: "invalid-plan" });
  expect(f.grants.size).toBe(0);
  const started = await f.tool(turn, "cadence_deliver", plan());
  expect(f.grants.get(String(started.runId))).toEqual({
    sendId: turn,
    imageModel,
  });
  await f.settle(turn);

  const next = f.send(id, "message", "Another delivery");
  const plain = await f.tool(next, "cadence_deliver", {
    ...plan(),
    goal: marker,
  });
  expect(plain.runId).toBe(deriveDeliveryRunId(next));
  expect(f.grants.has(String(plain.runId))).toBe(false);
  await f.settle(next);

  const invalid = f.send(id, "message", `${marker} plus another model`);
  expect(await f.tool(invalid, "cadence_deliver", plan())).toMatchObject({
    refused: "invalid-image-directive",
  });
  expect(f.proposals.has(deriveDeliveryRunId(invalid))).toBe(false);
  await f.settle(invalid);
});

it("one browser Send can investigate more than two batches and still start delivery", async () => {
  const f = fixture();
  const id = randomUUID();
  const turn = f.send(id, "enter", "/cadence investigate");
  for (let i = 0; i < 4; i++)
    expect(
      await f.tool(turn, "cadence_research", {
        goal: "g",
        questions: [`question ${i}`],
      }),
    ).toMatchObject({ questions: [{ question: 1 }] });
  expect(f.cw.records.state(id).runs).toHaveLength(4);
  const started = await f.tool(turn, "cadence_deliver", planWithoutIds());
  expect(started).toMatchObject({ runId: deriveDeliveryRunId(turn) });
  expect(f.proposals.get(String(started.runId))?.plan).toEqual(plan());
  await f.settle(turn);
  expect(() => f.send(id)).not.toThrow();
});

it("a refused delivery names the field at fault and is never steered into a smaller plan", async () => {
  const f = fixture();
  const id = randomUUID();
  const turn = f.send(id, "enter", "/cadence deliver");
  const instructions = f.instructions(turn);
  expect(instructions).toContain("fix that exact field and retry");
  expect(instructions).not.toContain("do not retry automatically");
  const investigation = randomUUID(),
    step = `research-2-${randomUUID()}`,
    unrecorded = randomUUID();
  f.recorded.add(investigation);
  f.recorded.add(step.slice("research-2-".length));
  const withInvestigation = (value: string) => ({
    ...plan(),
    investigations: [value],
  });
  for (const [args, said] of [
    [
      withInvestigation("research-2"),
      /^investigations\[0\]: "research-2" is not an investigation/u,
    ],
    [
      withInvestigation(unrecorded),
      /^investigations\[0\]: no answer is recorded under/u,
    ],
    [{ ...plan(), goal: "" }, /^goal: must not be empty/u],
    [
      {
        ...plan(),
        outcomes: [{ result: "R", conditions: [], forQuestions: ["surface"] }],
      },
      /^outcomes\[0\]\.forQuestions\[0\]: .*surface.*no submitted questions/u,
    ],
    [
      {
        ...plan(),
        tasks: [
          { id: "a", title: "A", instructions: "Do A", writes: ["a.txt"] },
        ],
      },
      /^tasks: Current delivery agreements do not declare tasks/u,
    ],
    [
      { ...plan(), documents: [".cadence/project.md"] },
      /^documents\[0\]: is managed automatically under \.cadence\//u,
    ],
    [
      { ...plan(), areas: ["../outside"] },
      /^areas\[0\]: is not a plain path inside the repository/u,
    ],
    [
      { ...plan(), design: "x".repeat(20000), acceptance: "y".repeat(13000) },
      /^plan: goal, design, decisions, assumptions and acceptance are \d+ bytes together \(goal \d+, design 20000, decisions \d+, assumptions 0, acceptance 13000\); together at most 32768/u,
    ],
  ] as const) {
    const refused = await f.tool(turn, "cadence_deliver", args);
    expect(refused, JSON.stringify(refused)).toMatchObject({
      refused: "invalid-plan",
    });
    expect(refused.notice).toMatch(said);
    expect(refused.notice).toContain(
      "without dropping user requirements, splitting or reducing the plan",
    );
    expect(refused.notice).not.toContain("oversize");
  }
  // A research step's own id names the same investigation identity.
  const byStep = await f.tool(turn, "cadence_deliver", withInvestigation(step));
  expect(byStep).toMatchObject({ runId: deriveDeliveryRunId(turn) });
  expect(f.proposals.get(String(byStep.runId))?.plan.investigations).toEqual([
    step.slice("research-2-".length),
  ]);
  await f.settle(turn);
  const next = f.send(id, "message", "another delivery");
  expect(
    await f.tool(next, "cadence_deliver", withInvestigation(investigation)),
  ).toMatchObject({ runId: deriveDeliveryRunId(next) });
  await f.settle(next);
});

it("a delivery may leave out what is empty, and an investigation takes what a model plausibly sends", async () => {
  const f = fixture();
  const id = randomUUID();
  const turn = f.send(id, "enter", "/cadence deliver");
  const full = plan();
  const { links: _links, build: _build, ...expectedWithoutLinks } = full;
  const brief = {
    goal: full.goal,
    design: full.design,
    acceptance: full.acceptance,
    checks: full.checks,
    delivery: full.delivery,
    assumptions: null,
  };
  const started = await f.tool(turn, "cadence_deliver", brief);
  expect(started).toMatchObject({
    runId: deriveDeliveryRunId(turn),
  });
  expect(f.proposals.get(String(started.runId))?.plan).toEqual({
    ...expectedWithoutLinks,
    decisions: "",
  });
  // Blank and repeated questions are dropped, an unknown field is ignored and
  // a lone question need not be a list.
  for (const [args, count] of [
    [{ goal: "g", questions: [" first ", "", "first", "second"] }, 2],
    [{ goal: "g", questions: "only one", parallel: 4, roots: [] }, 1],
    [
      { goal: "g", questions: Array.from({ length: 32 }, (_, i) => `q${i}`) },
      32,
    ],
  ] as const) {
    const result = await f.tool(turn, "cadence_research", args);
    expect(result.questions, JSON.stringify(result)).toHaveLength(count);
  }
  for (const [args, said] of [
    [
      { goal: "g", questions: Array.from({ length: 33 }, (_, i) => `q${i}`) },
      /^questions: has 33 questions; one investigation takes at most 32/u,
    ],
    [{ goal: "g", questions: ["", "  "] }, /^questions: needs at least one/u],
    [{ goal: "g", questions: [1] }, /^questions\[0\]: must be text/u],
    [{ questions: ["q"] }, /^goal: is missing/u],
  ] as const) {
    const refused = await f.tool(turn, "cadence_research", args);
    expect(refused).toMatchObject({ refused: "invalid" });
    expect(refused.notice).toMatch(said);
    expect(refused.notice).toContain("No investigation was started");
  }
  await f.settle(turn);
});

it("scopes continuation diagnostics to the conversation and starts continuation directly without leaking raw edits", async () => {
  const path = "tests/spawn.js";
  const continuation: NonNullable<WorkflowProposal["continuation"]> = {
    runId: randomUUID(),
    base: "a".repeat(40),
    digest: hash("seed"),
    agreement: hash("terms"),
    baseline: hash("baseline"),
    files: [path, "product.js", "removed"],
    deleted: ["removed"],
  };
  const f = fixture(
    async (run) => {
      run.status = "completed";
    },
    { continuation },
  );
  const turn = f.send(randomUUID(), "enter", "/cadence");
  const { id } = await f.tool(turn, "cadence_research", question);
  const run = f.runs.get(String(id))!;
  continuation.runId = run.id;
  run.status = "failed";
  run.phase = "finished";
  run.delivery = {
    workspace: {
      state: "retained",
      mode: "detached",
      candidateBase: continuation.base,
    },
    preparation: "ready",
    cleanup: { status: "retained" },
    integration: { status: "pending", after: null },
  } as WorkflowRun["delivery"];
  run.retained = {
    digest: hash("delta"),
    files: 3,
    changes: { added: 1, changed: 1, deleted: 1 },
  };
  const statusRes = await f.tool(turn, "cadence_status", { runId: run.id });
  expect(statusRes).toMatchObject({
    run: {
      id: run.id,
      status: "failed",
      continuation: {
        candidate: true,
        preservedFiles: 3,
        changes: run.retained.changes,
      },
    },
  });
  // Unscoped {} status also inlines continuation on recent runs.
  expect(await f.tool(turn, "cadence_status", {})).toMatchObject({
    runs: [
      expect.objectContaining({
        id: run.id,
        continuation: {
          candidate: true,
          preservedFiles: 3,
          changes: run.retained.changes,
        },
      }),
    ],
  });
  const other = f.send(randomUUID(), "enter", "/cadence");
  expect(
    await f.tool(other, "cadence_status", { runId: run.id }),
  ).toMatchObject({
    refused: "invalid",
  });
  const receipt = await f.tool(turn, "cadence_deliver", {
    continueFrom: run.id,
  });
  expect(receipt).toMatchObject({ runId: deriveDeliveryRunId(turn) });
  expect(JSON.stringify(receipt)).not.toContain(path);
  expect(f.runs.size).toBe(2);
  await f.settle(other);
  await f.settle(turn);
});

it("a research result has one entry per question: its last step, and the identity only of an answer", async () => {
  const child = randomUUID(),
    original = randomUUID();
  const step = (
    id: string,
    status: WorkflowRun["steps"][number]["status"],
    text: string,
    childRunId?: string,
  ): WorkflowRun["steps"][number] => ({
    id,
    ...(childRunId ? { childRunId } : {}),
    kind: "research",
    status,
    text,
    exitCode: status === "completed" ? 0 : 1,
    truncated: false,
  });
  const f = fixture(async (run) => {
    run.status = "completed";
    run.notice =
      "2 of 3 questions were answered; an unanswered one was asked a second time first.";
    run.steps = [
      step(
        `research-1-${randomUUID()}`,
        "failed",
        "first attempt",
        randomUUID(),
      ),
      {
        ...recordedStep(original, 2),
        text: "Reused recorded investigation",
      },
      step(
        `research-3-${randomUUID()}`,
        "failed",
        "first attempt",
        randomUUID(),
      ),
      // Asked again, alone, after the others.
      {
        ...step(
          `research-1-${randomUUID()}`,
          "completed",
          "A".repeat(5000),
          child,
        ),
        investigation: child,
      },
      step(
        `research-3-${randomUUID()}`,
        "failed",
        "The model request failed and automatic retries did not recover it.\nProvider: 429 rate limit (12 automatic retries)",
        randomUUID(),
      ),
    ];
  });
  const id = randomUUID();
  const turn = f.send(id, "enter", "/cadence investigate");
  const result = await f.tool(turn, "cadence_research", {
    goal: "g",
    questions: ["one", "two", "three"],
  });
  expect(result).toEqual({
    id: expect.any(String),
    status: "completed",
    notice: expect.stringContaining("2 of 3 questions were answered"),
    hint: expect.stringContaining("cadence_step"),
    questions: [
      {
        question: 1,
        status: "completed",
        investigation: child,
        text: expect.stringMatching(/^A{100}/u),
        truncated: true,
        result: { runId: result.id, stepId: expect.any(String) },
      },
      {
        question: 2,
        status: "completed",
        investigation: original,
        text: "Reused recorded investigation",
        truncated: false,
        result: { runId: result.id, stepId: expect.any(String) },
      },
      {
        question: 3,
        status: "failed",
        text: expect.stringContaining("Provider: 429 rate limit"),
        truncated: false,
        result: { runId: result.id, stepId: expect.any(String) },
      },
    ],
  });
  expect(
    Buffer.byteLength((result.questions as { text: string }[])[0].text),
  ).toBeLessThanOrEqual(4096);
  const started = await f.tool(turn, "cadence_deliver", planWithoutIds());
  expect(started).toMatchObject({
    runId: deriveDeliveryRunId(turn),
  });
  expect(f.proposals.get(String(started.runId))?.plan).toEqual({
    ...plan(),
    investigations: [child, original],
  });
  expect([...f.runs.keys()]).toEqual([result.id, started.runId]);
  await f.settle(turn);
});

it("coordinators can read the retained answer past its preview without another investigation", async () => {
  const secrets = ["private-canary"];
  const stepId = `research-1-${randomUUID()}`;
  // Escapes and astral characters exercise encoded IPC bounds and page edges.
  const answer =
    '"\\\n😀'.repeat(18000) +
    " The requested conclusion is at the end. private-canary";
  const f = fixture(
    async (run) => {
      run.status = "completed";
      run.steps = [
        {
          id: stepId,
          kind: "research",
          status: "completed",
          text: answer.slice(0, 16384),
          exitCode: 0,
          truncated: true,
        },
      ];
    },
    { secrets: () => secrets },
  );
  f.results.set(stepId, { text: answer, output: "", truncated: true });
  const turn = f.send(randomUUID(), "enter");
  const research = await f.tool(turn, "cadence_research", {
    goal: "g",
    questions: ["one"],
  });
  const question = (
    research.questions as { text: string; result: Record<string, unknown> }[]
  )[0];
  expect(question.text).not.toContain("requested conclusion");
  expect(question.result).toEqual({ runId: research.id, stepId });
  const initial = await f.tool(turn, "cadence_step", {
    ...question.result,
    page: 0,
    transcript: false,
  });
  expect(initial).toMatchObject({
    runId: research.id,
    stepId,
    page: 1,
    nextPage: 2,
  });
  expect(initial).not.toHaveProperty("digest");
  expect(initial).not.toHaveProperty("offset");
  let pageNum: number | null = 1;
  let retained = "";
  while (pageNum !== null) {
    const page = await f.tool(turn, "cadence_step", {
      ...question.result,
      page: pageNum,
    });
    expect(
      Buffer.byteLength(
        JSON.stringify({ id: 1, ok: true, text: JSON.stringify(page) }),
      ),
    ).toBeLessThan(384 * 1024);
    expect(page.limited).toBe(true); // A retained capture limit never becomes complete.
    const text = page.text as string;
    expect(text).not.toMatch(/[\ud800-\udfff]/u);
    expect(text).not.toContain("private-canary");
    retained += text;
    pageNum = (page.nextPage as number | null) ?? null;
  }
  expect(JSON.parse(retained).result.text).toContain(
    "requested conclusion is at the end",
  );
  expect(f.runs.size).toBe(1);
  const other = randomUUID();
  f.runs.set(other, f.run(other, "research"));
  const reads = f.detailReads.length;
  expect(
    await f.tool(turn, "cadence_step", { runId: other, stepId }),
  ).toMatchObject({ refused: "invalid" });
  expect(f.detailReads.length).toBe(reads);
  // Manual offset/digest cursors are rejected with clear guidance.
  expect(
    await f.tool(turn, "cadence_step", { ...question.result, offset: 0 }),
  ).toMatchObject({
    refused: "invalid",
    notice: expect.stringContaining("offset"),
  });
  expect(
    await f.tool(turn, "cadence_step", {
      ...question.result,
      digest: "a".repeat(64),
    }),
  ).toMatchObject({
    refused: "invalid",
    notice: expect.stringContaining("digest"),
  });
  // When underlying output changes between reads, host notes it in a short header instead of refusing.
  f.results.set(stepId, {
    text: "Whole refreshed retained answer",
    output: "",
    truncated: false,
  });
  const refreshed = await f.tool(turn, "cadence_step", question.result);
  expect(refreshed).toMatchObject({
    page: 1,
    totalPages: 1,
    limited: false,
    nextPage: null,
    refreshed: true,
  });
  expect(refreshed.text).toContain(
    "[Note: underlying step output changed since an earlier read in this turn.]",
  );
  expect(refreshed.text).toContain("Whole refreshed retained answer");
  expect(
    await f.tool(turn, "cadence_step", {
      ...question.result,
      stepId: "unknown",
    }),
  ).toMatchObject({ refused: "unavailable" });
  for (const badPage of [-1, 0.5, 99])
    expect(
      await f.tool(turn, "cadence_step", {
        ...question.result,
        page: badPage,
      }),
    ).toMatchObject({ refused: "invalid" });
  await f.settle(turn);
});

it("settlement retains an in-flight investigation after earlier calls have completed", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(() => pending);
  const id = randomUUID();
  const turn = f.send(id, "enter", "/cadence investigate");
  await f.tool(turn, "cadence_status", {});
  const investigation = f.tool(turn, "cadence_research", {
    goal: "g",
    questions: ["q"],
  });
  let settled = false;
  const settling = f.settle(turn)!.then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(() => f.send(id)).toThrow("conflict");
  release();
  await investigation;
  await settling;
  expect(() => f.send(id)).not.toThrow();
});

it("coordinator turns are per conversation, and a lost cadence-send reply observes its receipt", async () => {
  const f = fixture();
  const a = randomUUID(),
    b = randomUUID();
  const first = f.send(a, "enter", "/cadence");
  f.send(b, "enter", "/cadence");
  expect(() => f.send(a)).toThrow("conflict");
  // Same command ID after acceptance: receipt, even though revision moved on.
  expect(
    f.cw.send({
      kind: "cadence-send",
      commandId: first,
      conversationId: a,
      head: null,
      text: "/cadence",
      model: f.model,
      revision: 0,
      intent: "enter",
    }),
  ).toEqual({ kind: "accepted", commandId: first });
  await f.settle(first);
  expect(() => f.send(a)).not.toThrow();
});

it("a re-sent cadence-exit observes its receipt although the snapshot model drifted", () => {
  const f = fixture();
  // The fixture's conversations is a stand-in; the receipt rule itself is
  // the real owner's, so test it with the real service on the fixture files.
  const conversations = new Conversations({
    coordination: {
      directory: dirname(f.root),
      files: f.files,
      store: { root: f.root },
    } as unknown as ServiceCoordination,
    owner: f.owner as never,
    models: {} as never,
    choice: {} as never,
    agentDir: join(tmpdir(), "cadence-control-agent"),
    cwd: join(tmpdir(), "cadence-control-project"),
    secrets: () => [],
  });
  const conversationId = randomUUID(),
    commandId = randomUUID();
  const exit = {
    kind: "send" as const,
    commandId,
    conversationId,
    head: null,
    text: "exit cadence",
    model: f.model,
  };
  f.files.create(
    conversations.records.path(commandId, "accepted.json"),
    JSON.stringify({
      command: exit,
      at: 0,
      session: conversationId,
      parent: null,
      offset: 0,
    }),
  );
  // The snapshot drifted between the acceptance and the re-send: the exit
  // re-synthesizes its model from the current choice.
  const drifted = { ...f.model, accessGeneration: 2, catalogId: randomUUID() };
  expect(conversations.receipt({ ...exit, model: drifted }, true)).toEqual({
    kind: "accepted",
    commandId,
  });
  // A non-exit receipt still compares the model.
  const message = { ...exit, commandId: randomUUID(), text: "hello" };
  f.files.create(
    conversations.records.path(message.commandId, "accepted.json"),
    JSON.stringify({
      command: message,
      at: 0,
      session: conversationId,
      parent: null,
      offset: 0,
    }),
  );
  expect(conversations.receipt({ ...message, model: f.model })).toEqual({
    kind: "accepted",
    commandId: message.commandId,
  });
  expect(() => conversations.receipt({ ...message, model: drifted })).toThrow(
    "conflict",
  );
});

it("delivery admission is idempotent per send, refuses definite failures without claiming, and lets separate conversations run independently", async () => {
  const f = fixture();
  const id = randomUUID();
  const turn = f.send(id, "enter", "/cadence deliver");
  f.refuseDeliver("stale");
  expect(await f.tool(turn, "cadence_deliver", plan())).toMatchObject({
    refused: "stale",
  });
  expect(f.cw.records.state(id).runs).toEqual([]);
  expect(f.runs.size).toBe(0);
  f.refuseDeliver();
  const runId = deriveDeliveryRunId(turn);
  expect(await f.tool(turn, "cadence_deliver", plan())).toMatchObject({
    runId,
  });
  expect(f.cw.records.state(id).runs).toEqual([runId]);
  expect(await f.tool(turn, "cadence_deliver", plan())).toMatchObject({
    refused: "conflict",
  });
  expect(f.runs.size).toBe(1);
  await f.settle(turn);
  f.active.push(f.runs.get(runId) as WorkflowRun);
  // The same conversation cannot start research while its own implementation is active.
  const followup = f.send(id);
  expect(
    await f.tool(followup, "cadence_research", {
      goal: "another goal",
      questions: ["q"],
    }),
  ).toMatchObject({ refused: "checkout-busy" });
  await f.settle(followup);
  // Another conversation still starts its independent delivery cleanly.
  const other = randomUUID();
  const otherTurn = f.send(other, "enter", "/cadence parallel");
  expect(await f.tool(otherTurn, "cadence_deliver", plan())).toMatchObject({
    runId: deriveDeliveryRunId(otherTurn),
  });
  await f.settle(otherTurn);
});

it("list and link projections decode a record once per change and stay bounded", () => {
  const f = fixture();
  const id = randomUUID();
  f.send(id, "enter", "/cadence");
  f.cw.records.observe(id);
  const calls = f.hasTurnCalls();
  for (let i = 0; i < 5; i++)
    expect(f.cw.records.observe(id).enabled).toBe(true);
  expect(f.hasTurnCalls()).toBe(calls);
  f.send(id, "exit", "exit cadence");
  expect(f.cw.records.observe(id).enabled).toBe(false);
  const result = decodeWorkbenchResult({
    kind: "workflow-active",
    runs: [],
    links: [],
  });
  expect(result).toEqual({ kind: "workflow-active", runs: [], links: [] });
  // Older owners without links still decode, with no link inferred.
  expect(decodeWorkbenchResult({ kind: "workflow-active", runs: [] })).toEqual({
    kind: "workflow-active",
    runs: [],
    links: [],
  });
  expect(() =>
    decodeWorkbenchResult({
      kind: "workflow-active",
      runs: [],
      links: [{ runId: randomUUID(), conversationId: id }],
    }),
  ).toThrow();
});

it("an unremembered model preference never turns an installed choice into a failure", () => {
  const epoch = randomUUID();
  const choice = new OwnerModelChoice({
    owner: {
      lease: { assert() {}, registration: { epoch } },
      assertQuiescent() {},
      configurationInstalled() {},
    },
    writer: {
      configurationRevisionFloor: 0,
      quarantined: false,
      pendingWrites: 0,
      accounting: {
        owner: { leases: 0 },
        children: [],
        episodes: { count: 0 },
      },
    },
    models: {
      workerSettings: () => fixtureRuntime(),
      pending: 0,
      loading: false,
      replaceSelection: (selector: object, current: () => void) => {
        current();
        return { ...selector, sourceSelectionId: randomUUID() };
      },
    },
    access: { assertCurrent() {}, generation: 1 },
    remember() {
      throw new Error("Unsupported Cadence preferences");
    },
  } as unknown as ConstructorParameters<typeof OwnerModelChoice>[0]);
  const selector = {
    provider: "fixture",
    model: "fixed",
    api: "openai-completions" as const,
    thinking: "off" as const,
  };
  const chosen = choice.choose({
    expected: choice.snapshot().version,
    choice: selector,
  });
  expect(chosen.selected).toMatchObject(selector);
  expect(choice.snapshot()).toEqual(chosen);
});

it("the catalog shows a remembered preference read only, only when it is still offered", () => {
  const epoch = randomUUID();
  const selector = {
    provider: "fixture",
    model: "fixed",
    api: "openai-completions" as const,
    thinking: "off" as const,
  };
  let saved: unknown = selector;
  let installs = 0;
  const choice = new OwnerModelChoice({
    owner: {
      lease: { assert() {}, registration: { epoch } },
      assertQuiescent() {},
      configurationInstalled() {},
    },
    models: {
      workerSettings: () => fixtureRuntime(),
      pending: 0,
      loading: false,
      assertCurrent() {},
      catalog: () => ({
        status: "complete",
        withheld: 0,
        entries: [
          {
            provider: "fixture",
            model: "fixed",
            api: "openai-completions",
            thinking: [{ level: "off", selectable: true }],
            eligibility: "candidate",
          },
        ],
      }),
      replaceSelection: () => {
        installs++;
        throw new Error("not installed by reading");
      },
    },
    access: { assertCurrent() {}, generation: 1 },
    recall: () => {
      if (saved instanceof Error) throw saved;
      return saved;
    },
  } as unknown as ConstructorParameters<typeof OwnerModelChoice>[0]);
  expect(choice.catalog()).toMatchObject({
    selected: null,
    remembered: selector,
  });
  for (const value of [
    { ...selector, model: "gone" },
    { ...selector, thinking: "high" },
    new Error("Unsupported Cadence preferences"),
    null,
  ]) {
    saved = value;
    expect(choice.catalog().remembered).toBeNull();
  }
  expect(installs).toBe(0);
  expect(choice.snapshot().selected).toBeNull();
});

it("retained control directories never impose a lifetime conversation cap", () => {
  const f = fixture();
  const existing = randomUUID();
  f.send(existing, "enter", "/cadence");
  writeFileSync(join(f.root, "stray.txt"), "junk", { mode: 0o600 });
  for (let i = 0; i < 300; i++)
    mkdirSync(join(f.root, randomUUID()), { mode: 0o700 });
  expect(() => f.send(randomUUID(), "enter", "/cadence")).not.toThrow();
  expect(f.cw.records.state(randomUUID())).toMatchObject({ enabled: false });
  expect(f.cw.records.observe(existing).enabled).toBe(true);
  expect(() => f.send(existing, "exit", "exit cadence")).not.toThrow();
});

it("the recent 200-run projection is not an admission cap", async () => {
  const f = fixture();
  const id = randomUUID();
  const firstTurn = f.send(id, "enter", "/cadence");
  await f.settle(firstTurn);
  const record = join(f.root, id, "state.json");
  const full = JSON.parse(readFileSync(record, "utf8"));
  full.state.runs = Array.from({ length: 200 }, () => randomUUID());
  writeFileSync(record, JSON.stringify(full));
  const linkDirectory = join(
    f.root,
    "..",
    "conversations-v1",
    "workflow-links",
  );
  mkdirSync(linkDirectory, { recursive: true, mode: 0o700 });
  for (const runId of full.state.runs)
    writeFileSync(
      join(linkDirectory, `${runId}.json`),
      JSON.stringify({ runId, conversationId: id }),
      { mode: 0o600 },
    );
  const turn = f.send(id, "message", "deliver 201st");
  const started = await f.tool(turn, "cadence_deliver", plan());
  const runId = deriveDeliveryRunId(turn);
  expect(started).toMatchObject({ runId });
  await f.settle(turn);
  expect(f.cw.records.state(id).runs).toHaveLength(200);
  expect(f.cw.records.state(id).runs.at(-1)).toBe(runId);
  expect(
    readFileSync(join(linkDirectory, `${full.state.runs[0]}.json`), "utf8"),
  ).toBe(JSON.stringify({ runId: full.state.runs[0], conversationId: id }));
});

it("a transient read failure is reported as unavailable and never remembered", async () => {
  const f = fixture();
  const id = randomUUID();
  const turn = f.send(id, "enter", "/cadence");
  await f.tool(turn, "cadence_research", { goal: "g", questions: ["q"] });
  await f.settle(turn);
  const [runId] = f.cw.records.state(id).runs;
  f.ioFault("EMFILE");
  // First observation of the record fails with an I/O error, not bad content.
  expect(() => f.cw.records.state(id)).toThrow("unavailable");
  expect(f.cw.records.observe(id).notice).toMatch(
    /Conversation state unavailable\./u,
  );
  expect(f.cw.records.observe(id).notice).toBeDefined();
  f.ioFault();
  // Unchanged record bytes: the next read is a fresh, usable observation.
  expect(f.cw.records.observe(id)).toMatchObject({ enabled: true });
  expect(f.cw.records.observe(id).notice).toBeUndefined();
  expect(f.cw.records.state(id).notice).toBeUndefined();
  expect(f.cw.records.state(id).runs).toContain(runId);
});

it("a turn that reaches the coordinator carries the project's route table; leaving reads neither it nor the owner's secrets", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cadence-route-table-"));
  mkdirSync(join(cwd, ".cadence"), { recursive: true });
  writeFileSync(
    join(cwd, ".cadence/project.md"),
    "# Project knowledge\n\n## Routes\n\n- `src/search` -> `engineering/search.md#Tokens` — how text is split\n",
  );
  let available = true,
    asked = 0;
  const f = fixture(undefined, {
    cwd,
    // What the owner knows as secret comes from its model context, which may
    // be unusable when the user only wants to leave.
    secrets: () => {
      asked++;
      if (!available) throw new ContractError("stale");
      return [];
    },
  });
  const id = randomUUID();
  const entered = f.send(id, "enter", "/cadence");
  expect(f.instructions(entered)).not.toContain("engineering/search.md#Tokens");
  expect(f.context(entered)).toContain(
    "PROJECT ROUTE TABLE (.cadence/project.md",
  );
  expect(f.context(entered)).toContain(
    "`src/search` -> `engineering/search.md#Tokens`",
  );
  available = false;
  asked = 0;
  const left = f.send(id, "exit", "exit cadence");
  expect(f.cw.records.state(id).enabled).toBe(false);
  expect(asked).toBe(0);
  // The shared policy stays static; leaving attaches no dynamic context and reads no route table.
  expect(f.instructions(left)).not.toContain("engineering/search.md#Tokens");
  expect(f.context(left)).toBe("");
});

it("design batch validates choices, preserves submitted design across research, delivers directly, and enforces next: discuss", async () => {
  const prior = randomUUID(),
    afterCard = randomUUID(),
    additional = randomUUID();
  const batches = [[prior], [afterCard], [prior, additional]];
  const f = fixture(async (run) => {
    run.status = "completed";
    run.steps = batches.shift()!.map((id, i) => recordedStep(id, i + 1));
  });
  const id = randomUUID();
  const read = () => f.cw.records.state(id);
  const start = f.send(id, "enter");
  // Rejects legacy agreement / option.outcome fields.
  const legacyQuestions = designQuestionsFixture.map((q) => ({
    ...q,
    options: q.options.map((o) => ({
      ...o,
      outcome: { result: `Apply ${o.label}`, conditions: [q.acceptance] },
    })),
  }));
  expect(
    await f.tool(start, "cadence_design", {
      questions: legacyQuestions,
      agreement: { ...plan(), outcomes: [] },
    }),
  ).toMatchObject({
    refused: "invalid",
    notice: expect.stringMatching(/agreement:.*cadence_deliver/),
  });
  expect(
    await f.tool(start, "cadence_design", { questions: legacyQuestions }),
  ).toMatchObject({
    refused: "invalid",
    notice: expect.stringMatching(
      /questions\[0\].options\[0\].outcome:.*cadence_deliver/,
    ),
  });
  await f.tool(start, "cadence_research", question);
  const [firstQuestion, dependent, lastQuestion] = designQuestionsFixture;
  for (const [when, field] of [
    [{ question: firstQuestion.id, option: "" }, "option"],
    [{ question: "", option: "frames" }, "question"],
    [{ question: lastQuestion.id, option: "quiet" }, "question"],
    [{ question: firstQuestion.id, option: "missing" }, "option"],
  ] as const) {
    expect(
      await f.tool(start, "cadence_design", {
        questions: [firstQuestion, { ...dependent, when }, lastQuestion],
      }),
    ).toMatchObject({
      refused: "invalid",
      notice: expect.stringContaining(`questions[1].when.${field}:`),
    });
    expect(read().design).toBeUndefined();
  }
  expect(
    await f.tool(start, "cadence_design", {
      questions: [
        { ...firstQuestion, when: { question: "", option: "" } },
        dependent,
        { ...lastQuestion, when: null },
      ],
    }),
  ).toMatchObject({ designId: expect.any(String), next: "deliver" });
  await f.tool(start, "cadence_research", question);
  expect(read().design?.investigations).toEqual([prior]);
  expect(read().design?.questions).toEqual(designQuestionsFixture);
  expect(read().design?.at).toEqual(expect.any(Number));
  // Cannot deliver while user is still answering the displayed batch.
  expect(await f.tool(start, "cadence_deliver", plan())).toMatchObject({
    refused: "design-pending",
  });
  await f.settle(start);
  const first = read();
  expect(first.design?.submitted).toBe(false);
  const edit = (
    state: typeof first,
    answers: NonNullable<typeof first.design>["answers"],
    commandId = randomUUID(),
  ) =>
    f.cw.editDesign(
      {
        kind: "cadence-design-edit",
        commandId,
        conversationId: id,
        revision: state.revision,
        designId: state.design!.id,
        answers,
        head: f.leaves.get(id) ?? null,
      },
      caller,
    );
  expect(() =>
    edit(first, [{ question: "motion", other: "Flag bearer\tbadge" }]),
  ).toThrow("forbidden");
  expect(read()).toEqual(first);
  const firstEditId = randomUUID();
  const firstEdited = edit(
    first,
    [
      { question: "surface", option: "everywhere" },
      { question: "blur", option: "heavy" },
      { question: "motion", other: "Keep keyboard focus still" },
    ],
    firstEditId,
  );
  expect(decodeWorkbenchResult(firstEdited)).toMatchObject({
    kind: "cadence-design-edited",
    commandId: firstEditId,
    state: { id, revision: first.revision + 1 },
  });
  expect(() => edit(first, [])).toThrow(UnacceptedConversationCommand);
  expect(() => edit(first, [])).toThrow("stale");
  const before = read();
  const client = new ServiceClient({
    workbenchCommand: async (request: WorkbenchCommand) => ({
      kind: "ok",
      value: f.cw.editDesign(
        request as Extract<WorkbenchCommand, { kind: "cadence-design-edit" }>,
        caller,
      ),
    }),
  } as never);
  const clientEditId = randomUUID();
  const clientReply = await client.workbenchCommand({
    kind: "cadence-design-edit",
    commandId: clientEditId,
    conversationId: id,
    revision: before.revision,
    designId: before.design!.id,
    answers: [
      { question: "surface", option: "frames" },
      ...before.design!.answers.slice(1),
    ],
    head: f.leaves.get(id) ?? null,
  });
  expect(clientReply).toMatchObject({
    kind: "ok",
    value: {
      kind: "cadence-design-edited",
      commandId: clientEditId,
      state: { id, revision: before.revision + 1 },
    },
  });
  const changed = read().design!;
  expect(changed.investigations).toEqual([prior]);
  expect(changed.answers).toEqual([
    { question: "surface", option: "frames" },
    { question: "motion", other: "Keep keyboard focus still" },
  ]);
  expect(() => f.send(id, "design", "stale client summary")).toThrow("stale");
  const submitted = f.send(
    id,
    "design",
    designSummary(reviseDesign(changed, changed.answers, true)),
  );
  expect(read().design?.submitted).toBe(true);
  expect(f.instructions(submitted)).not.toContain("Keep keyboard focus still");
  expect(f.instructions(submitted)).toContain("cadence_deliver");
  expect(f.context(submitted)).toContain(
    "Custom answer: Keep keyboard focus still",
  );
  expect(f.context(submitted)).toContain("Selected: Frames (frames)");
  // Follow-up research must NOT consume the submitted design (P1-2).
  await f.tool(submitted, "cadence_research", {
    ...question,
    questions: ["q", "extra"],
  });
  expect(read().design?.submitted).toBe(true);
  // Validation failure releases the turn claim and preserves design.
  expect(
    await f.tool(submitted, "cadence_deliver", {
      ...planWithoutIds(),
      checks: [],
    }),
  ).toMatchObject({ refused: "invalid-plan" });
  expect(read().design?.investigations).toEqual([prior]);
  // Submitted design choices auto-bind even when outcomes[].forQuestions is miswritten or partial!
  const miswritten = designPlan();
  miswritten.outcomes[0].forQuestions = ["surface", "wrong-question-id"];
  const started = await f.tool(
    submitted,
    "cadence_deliver",
    planWithoutIds(miswritten),
  );
  const runId = deriveDeliveryRunId(submitted);
  expect(started).toMatchObject({ runId });
  expect(f.grants.has(runId)).toBe(false);
  expect(f.proposals.get(runId)?.plan).toEqual({
    ...designPlan(),
    outcomes: [
      {
        result: "Apply the selected glass treatment",
        conditions: ["Local checkout only"],
        choices: [
          "Where should glass appear? — Frames",
          "Which motion? — Keep keyboard focus still",
        ],
      },
    ],
    investigations: [prior, additional],
  });
  expect(read().design).toBeUndefined();
  expect(read().runs).toContain(runId);
  await f.settle(submitted);

  // Discussion-only design refuses cadence_deliver.
  const discuss = f.send(id, "message", "let us discuss options first");
  expect(
    await f.tool(discuss, "cadence_design", {
      next: "discuss",
      questions: designQuestionsFixture,
    }),
  ).toMatchObject({ next: "discuss" });
  await f.settle(discuss);
  const reply = f.send(id, "message", "按你推荐的来");
  expect(read().design?.submitted).toBe(true);
  expect(
    await f.tool(reply, "cadence_deliver", planWithoutIds(designPlan())),
  ).toMatchObject({ refused: "discuss-only" });
  await f.settle(reply);
  // A subsequent implementation turn after discussion clears the discussed batch
  // and delivers cleanly without requiring forQuestions for the earlier discussion.
  const followUp = f.send(id, "message", "ok, implement it now");
  expect(read().design).toBeUndefined();
  expect(
    await f.tool(followUp, "cadence_deliver", planWithoutIds()),
  ).toMatchObject({ runId: deriveDeliveryRunId(followUp) });
  await f.settle(followUp);
});

it("pre-upgrade saved proposal decodes read-only as archivedProposal and never executes automatically", async () => {
  const f = fixture(),
    id = randomUUID(),
    start = f.send(id, "enter");
  await f.settle(start);
  const saved = f.cw.records.state(id);
  const legacyProposal: WorkflowProposal = {
    id: randomUUID(),
    epoch: f.model.epoch,
    cwd: "/project",
    digest: "a".repeat(64),
    observation: "b".repeat(64),
    model: f.model,
    plan: plan(),
  };
  plant(f.root, id, { ...saved, proposal: legacyProposal });
  const observed = f.cw.records.observe(id);
  expect(observed.archivedProposal).toEqual(legacyProposal);
  expect(f.runs.size).toBe(0);
});

it("design decoding stays backward compatible with undated records and active execution blocks submitted design edits", async () => {
  const undated = newDesign(randomUUID(), {
    questions: designQuestionsFixture,
  });
  expect(undated.at).toBeUndefined();
  expect(decodeDesign(undated)).toEqual(undated);
  const dated = newDesign(
    randomUUID(),
    { questions: designQuestionsFixture },
    undefined,
    1_700_000_000_000,
  );
  expect(decodeDesign(dated)).toEqual(dated);
  const publication = { session: randomUUID(), entry: "1234abcd" };
  const fromBrowser = { ...dated, investigations: [randomUUID()], publication };
  expect(decodeDesign(fromBrowser)).toEqual(fromBrowser);
  const currentCard = {
    ...fromBrowser,
    publication: { ...publication, source: randomUUID() },
  };
  expect(decodeDesign(currentCard)).toEqual(currentCard);
  for (const bad of [
    { ...publication, source: "/local/session.jsonl" },
    { ...publication, source: null },
    null,
    { entry: "1234abcd" },
    { ...publication, entry: "a/b" },
    { ...publication, extra: true },
  ])
    expect(() => decodeDesign({ ...fromBrowser, publication: bad })).toThrow();
  expect(() =>
    newDesign(randomUUID(), { questions: designQuestionsFixture, publication }),
  ).toThrow();
  expect(() => decodeDesign({ ...dated, at: -1 })).toThrow("invalid");
  expect(() => decodeDesign({ ...dated, at: "now" })).toThrow("invalid");

  // Legacy persisted state from before retirement-on-approval may still carry
  // a submitted design while an implementation run is active: edits refuse.
  const f = fixture(),
    id = randomUUID(),
    turn = f.send(id, "enter");
  await f.tool(turn, "cadence_design", { questions: designQuestionsFixture });
  await f.settle(turn);
  const submitTurn = f.send(id, "message", "按你推荐的来");
  await f.settle(submitTurn);
  const current = f.cw.records.state(id);
  const runId = randomUUID();
  f.active.push({
    id: runId,
    goal: "Legacy running implementation",
    status: "running",
    phase: "implementing",
    notice: "",
    steps: [],
  } as unknown as WorkflowRun);
  writeFileSync(
    f.cw.records.path(id),
    canonicalJson({
      schema: "cadence-conversation-workflow/1",
      state: { ...current, runs: [runId] },
    }),
  );
  expect(() =>
    f.cw.editDesign(
      {
        kind: "cadence-design-edit",
        commandId: randomUUID(),
        conversationId: id,
        revision: current.revision,
        designId: current.design!.id,
        answers: [],
        head: f.leaves.get(id) ?? null,
      },
      caller,
    ),
  ).toThrow("conflict");
});

it("a coordinator reads current project sections without a research run", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "read-knowledge-"));
  const f = fixture(undefined, { cwd });
  const turn = f.send(randomUUID(), "enter");
  const investigation = randomUUID();
  expect(
    await f.tool(turn, "cadence_knowledge", { investigation }),
  ).toMatchObject({
    investigation,
    answer: "retained fixture",
  });
  for (const [args, field] of [
    [{ path: "AGENTS.md" }, "path"],
    [{ path: "AGENTS.md", section: "Themes" }, "path"],
    [{ path: "reference.css", match: "--glass-bg" }, "path"],
    [{}, "investigation"],
  ] as const) {
    expect(await f.tool(turn, "cadence_knowledge", args)).toMatchObject({
      refused: "invalid",
      notice: expect.stringContaining(field),
    });
  }
  expect(f.runs.size).toBe(0);
  await f.settle(turn);
});

it("observes Git placement and local dependency links without a research worker or repository-wide cleanliness prerequisite", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "checkout-facts-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=work");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=local@example.invalid",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "base",
  );
  writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
  mkdirSync(join(cwd, "node_modules"));
  const f = fixture(undefined, { cwd });
  const turn = f.send(randomUUID(), "enter");
  const ctx = f.context(turn);
  expect(ctx).toContain("REPO STATE (data): branch work;");
  expect(ctx).toContain(`HEAD ${git("rev-parse", "--short", "HEAD")};`);
  expect(ctx).toContain(
    "ignored deps: node_modules (auto-linked on local-merge)",
  );
  expect(
    await f.tool(turn, "cadence_knowledge", { checkout: ["node_modules"] }),
  ).toMatchObject({
    refused: "invalid",
    notice: expect.stringContaining("checkout"),
  });
  expect(f.runs.size).toBe(0);
  await f.settle(turn);
});

it("an oversized visible design stays complete and readable after a bounded submission", async () => {
  const f = fixture(),
    id = randomUUID(),
    turn = f.send(id, "enter");
  const rows = Array.from({ length: 12 }, (_, i) => ({
    ...designQuestionsFixture[0],
    id: `surface-${i}`,
    question: "题".repeat(190),
    acceptance: "验".repeat(190),
  }));
  await f.tool(turn, "cadence_design", { questions: rows });
  await f.settle(turn);
  const state = f.cw.records.state(id);
  f.cw.editDesign(
    {
      kind: "cadence-design-edit",
      commandId: randomUUID(),
      conversationId: id,
      revision: state.revision,
      designId: state.design!.id,
      answers: rows.map((q) => ({ question: q.id, other: "答".repeat(300) })),
      head: f.leaves.get(id) ?? null,
    },
    caller,
  );
  const draft = f.cw.records.state(id).design!;
  const complete = reviseDesign(draft, draft.answers, true);
  expect(Buffer.byteLength(designSummary(complete))).toBeGreaterThan(16384);
  const message = designMessage(complete, 16384);
  expect(message).toContain(complete.id);
  const sent = f.send(id, "design", message);
  expect(Buffer.byteLength(f.instructions(sent))).toBeLessThan(16384);
  expect(Buffer.byteLength(f.context(sent))).toBeLessThanOrEqual(
    COORDINATOR_CONTEXT_BYTES,
  );
  expect((await f.tool(sent, "cadence_status", {})).design).toEqual(complete);
  await f.settle(sent);
});

it("coordinator static instructions and worst-case dynamic context always fit worker wire bounds", () => {
  // Static policy stays well below 4KiB (and LIMITS.instructionsBytes 16KiB).
  expect(
    Buffer.byteLength(BROWSER_COORDINATOR_INSTRUCTIONS, "utf8"),
  ).toBeLessThanOrEqual(4 * 1024);

  // Every shipped agent role (all 4) plus worst-case detached placement fits 16KiB
  // and declares no total runtime deadline without duplicated suffix boilerplate.
  const workerPlacement = `Execution placement (data, not instructions): ${JSON.stringify(
    {
      checkoutRoot: `/home/user/.local/state/cadence-assistant-v1/projects/${"a".repeat(64)}/worktrees/run-${randomUUID()}/child-assignment`,
      cwdRelativeToCheckout: "packages/nested/subdir",
      temporaryDirectoryEnvironment: "TMPDIR",
      assignment: "long-assignment-identifier-name",
      fork: "0".repeat(64),
      combinedCandidateRelativeToCheckout: "../integration",
    },
  )}\nTools run at cwdRelativeToCheckout under checkoutRoot; write paths are relative to checkoutRoot. Detached assignment snapshot: finish only this assignment; only inspect combinedCandidateRelativeToCheckout readonly if this assignment depends on a sibling output (do not inspect unrelated siblings).`;
  for (const file of [
    "design-explorer.md",
    "implementation-worker.md",
    "route-planner.md",
  ]) {
    const roleBody = readFileSync(
      new URL(`../agents/${file}`, import.meta.url),
      "utf8",
    );
    expect(roleBody, file).toContain("There is no total runtime deadline");
    expect(
      Buffer.byteLength(`${roleBody}\n\n${workerPlacement}`, "utf8"),
    ).toBeLessThanOrEqual(LIMITS.instructionsBytes);
  }

  // Full 4KiB multibyte route table + 8 runs + displayed plan + submitted design
  // + long paths + max 32KiB user prompt must decode cleanly within LIMITS.publicRequestBytes.
  const cwd = mkdtempSync(join(tmpdir(), "cadence-budget-"));
  mkdirSync(join(cwd, ".cadence"), { recursive: true });
  writeFileSync(
    join(cwd, ".cadence/project.md"),
    `# Project knowledge\n\n## Routes\n\n${"- `src/模块` -> `engineering/架构说明.md#约束` — 中文路由说明条目\n".repeat(120)}`,
  );
  const longPath = `${cwd}/${"nested-workspace/".repeat(40)}app`;
  const context = buildCoordinatorContext({
    execution: { cwd: longPath, checkoutRoot: cwd },
    runs: Array.from({ length: 12 }, () => randomUUID()),
    proposal: {
      id: randomUUID(),
      epoch: randomUUID(),
      digest: "a".repeat(64),
      observation: "b".repeat(64),
      model: {
        epoch: randomUUID(),
        accessGeneration: 1,
        configRev: 1,
        catalogId: randomUUID(),
      },
      plan: { ...plan(), goal: "目".repeat(256) },
      cwd: longPath,
    },
    design: {
      id: randomUUID(),
      revision: 3,
      next: "deliver",
      submitted: true,
      questions: [],
      answers: [],
    },
    projectRoot: cwd,
    secrets: [],
  });
  expect(Buffer.byteLength(context, "utf8")).toBeLessThanOrEqual(
    COORDINATOR_CONTEXT_BYTES,
  );
  expect(context).toContain("PROJECT ROUTE TABLE (.cadence/project.md");
  expect(context).toContain(`cwd ${longPath}; checkout root ${cwd}`);
  // Static prefix (cwd + route table) precedes dynamic runs, design and proposal for prompt-cache reuse.
  const routePos = context.indexOf("PROJECT ROUTE TABLE (.cadence/project.md");
  const runsPos = context.indexOf("Current workflow IDs");
  const designPos = context.indexOf("Active design");
  const proposalPos = context.indexOf("Archived pre-upgrade plan");
  expect(routePos).toBeGreaterThan(0);
  expect(runsPos).toBeGreaterThan(routePos);
  expect(designPos).toBeGreaterThan(runsPos);
  expect(proposalPos).toBeGreaterThan(designPos);
  // Full agreement goal (>256B) is preserved rather than clipped to 256 bytes.
  expect(context).toContain("目".repeat(256));
  const request = decodeWorkerPublicRequest({
    protocol: 2,
    taskId: randomUUID(),
    taskKind: "research",
    runId: randomUUID(),
    childRunId: randomUUID(),
    assignmentId: "conversation",
    purpose: "research",
    model: {
      sourceSelectionId: randomUUID(),
      provider: "openai",
      model: "gpt-5",
      api: "openai-responses",
      thinking: "high",
    },
    role: {
      role: "design-explorer",
      sha256: hash(BROWSER_COORDINATOR_INSTRUCTIONS),
    },
    context,
    instructions: BROWSER_COORDINATOR_INSTRUCTIONS,
    prompt: "p".repeat(32768),
    handoff: { graphRevision: 1, inputs: [] },
  });
  expect(Buffer.byteLength(canonicalJson(request), "utf8")).toBeLessThanOrEqual(
    LIMITS.publicRequestBytes,
  );

  // Tight context budget clips route table safely without throwing or breaking UTF-8,
  // independent of ambient TMPDIR path length (e.g. inside Cadence RunEnvironment).
  const withoutRouteBytes = Buffer.byteLength(
    buildCoordinatorContext({
      execution: { cwd, checkoutRoot: cwd },
      runs: [randomUUID()],
      proposal: null,
      projectRoot: join(cwd, "no-cadence-subdir"),
      secrets: [],
    }),
    "utf8",
  );
  const tightLimit = Math.max(900, withoutRouteBytes + 320);
  const tight = buildCoordinatorContext({
    execution: { cwd, checkoutRoot: cwd },
    runs: [randomUUID()],
    proposal: null,
    projectRoot: cwd,
    secrets: [],
    maxBytes: tightLimit,
  });
  expect(Buffer.byteLength(tight, "utf8")).toBeLessThanOrEqual(tightLimit);
  expect(tight).toContain("[Route table truncated to context budget.]");
  expect(tight).not.toContain("\uFFFD");
});

it("browser model padding selects the actual reader; direct owner requests remain closed", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "lookup-"));
  const f = fixture(undefined, { cwd }),
    turn = f.send(randomUUID(), "enter");
  const lookup = vi.spyOn(f.cw, "knowledge");
  const id = randomUUID();
  expect(
    await f.tool(turn, "cadence_knowledge", { investigation: id }),
  ).toMatchObject({
    answer: "retained fixture",
  });
  lookup.mockClear();
  for (const [args, field] of [
    [{ other: "" }, "other"],
    [{ path: "notes.md" }, "path"],
    [{ checkout: ["deps"] }, "checkout"],
    [{ investigation: 5 }, "investigation"],
  ] as const)
    expect(await f.tool(turn, "cadence_knowledge", args)).toMatchObject({
      refused: "invalid",
      notice: expect.stringContaining(field),
    });
  expect(lookup).not.toHaveBeenCalled();
  const owner = Object.assign(Object.create(Workbench.prototype), {
    cadence: f.cw,
    o: { owner: f.owner },
  });
  const read = (source: object) =>
    owner.read({ kind: "project-knowledge", source });
  expect(() => read({ checkout: [], extra: "" })).toThrow("invalid");
  await expect(
    read({ path: "package.json", match: " verify " }),
  ).rejects.toThrow("invalid");
  lookup.mockClear();
  expect(JSON.parse((await read({ investigation: id })).text)).toMatchObject({
    answer: "retained fixture",
  });
  expect(lookup).toHaveBeenCalledOnce();
  await f.settle(turn);
});

it("an ordinary send with exitRevision atomically exits Cadence, retires design, keeps runs and refuses stale or active states without effect", async () => {
  const f = fixture();
  const id = randomUUID();
  const enterTurn = f.send(id, "enter");
  await f.tool(enterTurn, "cadence_design", {
    questions: designQuestionsFixture,
  });
  await f.tool(enterTurn, "cadence_research", {
    goal: "check",
    questions: ["q1"],
  });
  await f.settle(enterTurn);
  const draftDesign = f.cw.records.state(id).design!;
  expect(() =>
    f.send(id, "design", designSummary(reviseDesign(draftDesign, [], true))),
  ).toThrow("stale");
  const activeTurn = f.send(id, "message", "use all recommendations");
  let before = f.cw.records.state(id);
  expect(before.enabled).toBe(true);
  expect(before.design?.submitted).toBe(true);
  expect(before.runs).toHaveLength(1);

  const ordinary = (
    overrides: Partial<Extract<WorkbenchCommand, { kind: "send" }>> = {},
  ): Extract<WorkbenchCommand, { kind: "send" }> => ({
    kind: "send",
    commandId: randomUUID(),
    conversationId: id,
    head: null,
    text: "handle directly",
    model: f.model,
    exitRevision: before.revision,
    ...overrides,
  });

  // Active coordinator turn refuses with conflict and changes nothing.
  expect(() => f.cw.exitAndSend(ordinary())).toThrow("conflict");
  expect(f.cw.records.state(id)).toEqual(before);

  await f.settle(activeTurn);
  before = f.cw.records.state(id);

  // Stale exitRevision refuses without changing state.
  expect(() =>
    f.cw.exitAndSend(ordinary({ exitRevision: before.revision - 1 })),
  ).toThrow("stale");
  expect(f.cw.records.state(id)).toEqual(before);

  // Ordinary send WITHOUT exitRevision still refuses via Workbench.send.
  const workbench = Object.assign(Object.create(Workbench.prototype), {
    o: { owner: f.owner },
    cadence: f.cw,
    conversations: f.conversations,
    images: { claim: () => [] },
  }) as Workbench;
  const plain = ordinary();
  delete plain.exitRevision;
  expect(() => workbench.command(plain)).toThrow(UnacceptedConversationCommand);
  expect(f.cw.records.state(id).enabled).toBe(true);

  // Atomic exit-and-send succeeds as an ordinary turn (no coordinator control).
  const cmd = ordinary();
  const accepted = workbench.command(cmd);
  expect(accepted).toEqual({ kind: "accepted", commandId: cmd.commandId });
  const after = f.cw.records.state(id);
  expect(after).toEqual({
    id,
    revision: before.revision + 1,
    enabled: false,
    head: cmd.commandId,
    runs: before.runs,
  });
  expect(after.design).toBeUndefined();
  expect(f.controls.has(cmd.commandId)).toBe(false);

  // Lost-reply retry observes its receipt idempotently.
  expect(workbench.command(cmd)).toEqual({
    kind: "accepted",
    commandId: cmd.commandId,
  });

  // Already-exited conversation refuses another exitRevision send with effect:none.
  expect(() =>
    workbench.command(ordinary({ exitRevision: after.revision })),
  ).toThrow(UnacceptedConversationCommand);
});

it("cadence_status rejects retired proposal option and validates run/step fields", async () => {
  const f = fixture(undefined, { secrets: () => ["secret-token-xyz"] });
  const id = randomUUID();
  const turn = f.send(id, "enter", "/cadence deliver");
  for (const empty of [
    {},
    { runId: "" },
    { runId: null },
    { runId: false },
    { runId: 0 },
  ])
    expect(await f.tool(turn, "cadence_status", empty)).toEqual({ runs: [] });
  expect(
    await f.tool(turn, "cadence_status", { runId: randomUUID() }),
  ).toMatchObject({ refused: "invalid" });
  expect(
    await f.tool(turn, "cadence_status", { proposal: true }),
  ).toMatchObject({ refused: "invalid" });
  expect(
    await f.tool(turn, "cadence_status", { stepId: "step-1" }),
  ).toMatchObject({
    refused: "invalid",
    notice: expect.stringContaining("cadence_step"),
  });
  await f.settle(turn);
});

it("concurrent research batches inherit in admission order; explicit lists never get repaired or replaced", async () => {
  const first = randomUUID(),
    second = randomUUID();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let n = 0;
  const f = fixture(async (run) => {
    if (++n === 1) {
      await wait;
      run.steps = [recordedStep(first)];
    } else {
      const { investigation: childRunId, ...unindexed } = recordedStep(
        randomUUID(),
        3,
      );
      run.steps = [
        recordedStep(second),
        recordedStep(first, 2),
        { ...unindexed, childRunId },
      ];
    }
    run.status = "completed";
  });
  const id = randomUUID();
  const turn = f.send(id, "enter");
  const pending = f.tool(turn, "cadence_research", question);
  await f.tool(turn, "cadence_research", {
    ...question,
    questions: ["q2", "cached q", "unindexed preview"],
  });
  release();
  await pending;
  const typo = `${second[0] === "0" ? "1" : "0"}${second.slice(1)}`;
  expect(
    await f.tool(turn, "cadence_deliver", {
      ...plan(),
      investigations: [first, typo],
    }),
  ).toMatchObject({
    refused: "invalid-plan",
    notice: expect.stringContaining(
      `investigations[1]: no answer is recorded under "${typo}"`,
    ),
  });
  // After validation refusal, the turn can still deliver with inherited IDs in admission order.
  const started = await f.tool(turn, "cadence_deliver", planWithoutIds());
  expect(started).toMatchObject({ runId: deriveDeliveryRunId(turn) });
  expect(f.proposals.get(String(started.runId))?.plan).toEqual({
    ...plan(),
    investigations: [first, second],
  });
  await f.settle(turn);
  for (const investigations of [[second], []]) {
    const next = f.send(id, "message", `explicit ${investigations.length}`);
    const out = await f.tool(next, "cadence_deliver", {
      ...plan(),
      investigations,
    });
    expect(f.proposals.get(String(out.runId))?.plan).toEqual({
      ...plan(),
      investigations,
    });
    await f.settle(next);
  }
});

it("an unchanged rejected delivery is validated again when its evidence becomes available", async () => {
  const id = randomUUID();
  const f = fixture(async (run) => {
    run.status = "completed";
    run.steps = [recordedStep(id)];
  });
  const turn = f.send(randomUUID(), "enter");
  const deliver = () =>
    f.tool(turn, "cadence_deliver", { ...plan(), investigations: [id] });
  expect(await deliver()).toMatchObject({ refused: "invalid-plan" });
  expect((await deliver()).notice).toMatch(/unchanged.*investigations/i);
  await f.tool(turn, "cadence_research", question);
  expect(await deliver()).toMatchObject({ runId: deriveDeliveryRunId(turn) });
  await f.settle(turn);
});

it("a browser design keeps both research batches even when delivery will exceed its reference limit", async () => {
  const ids = Array.from({ length: 33 }, () => randomUUID());
  const batches = [ids.slice(0, 17), ids.slice(17)];
  let n = 0;
  const f = fixture(async (run) => {
    run.steps = batches[n++].map((id, i) => recordedStep(id, i + 1));
    run.status = "completed";
  });
  const id = randomUUID();
  const turn = f.send(id, "enter");
  for (const questions of batches)
    await f.tool(turn, "cadence_research", {
      goal: "research",
      questions: questions.map((_, i) => `question ${i}`),
    });
  const { designId } = await f.tool(turn, "cadence_design", {
    questions: designQuestionsFixture,
  });
  expect(designId).toEqual(expect.any(String));
  await f.settle(turn);
  const confirm = f.send(id, "message", "use your recommendations");
  expect(f.cw.records.state(id).design).toMatchObject({
    id: designId,
    submitted: true,
    investigations: ids,
  });
  expect(
    await f.tool(confirm, "cadence_deliver", planWithoutIds(designPlan())),
  ).toMatchObject({
    refused: "invalid-plan",
    notice: expect.stringContaining("investigations: has 33 entries"),
  });
  expect(f.cw.records.state(id).design?.investigations).toEqual(ids);
  await f.settle(confirm);
});

it("aborted research still joins its owner but cannot contribute to this send or another conversation", async () => {
  const prior = randomUUID();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(async (run) => {
    await wait;
    run.steps = [recordedStep(prior)];
    run.status = "completed";
  });
  const id = randomUUID(),
    other = randomUUID();
  const turn = f.send(id, "enter"),
    independent = f.send(other, "enter");
  const aborted = new AbortController();
  const pending = f.tool(turn, "cadence_research", question, aborted.signal);
  aborted.abort();
  release();
  const joined = await pending;
  expect(joined.status).toBe("completed");
  const started = await f.tool(turn, "cadence_deliver", planWithoutIds());
  expect(f.proposals.get(String(started.runId))?.plan.investigations).toEqual(
    [],
  );
  await f.tool(turn, "cadence_research", question); // This one still belongs to turn.
  const otherStart = await f.tool(
    independent,
    "cadence_deliver",
    planWithoutIds(),
  );
  expect(
    f.proposals.get(String(otherStart.runId))?.plan.investigations,
  ).toEqual([]);
  await f.settle(turn);
  const next = f.send(id, "message", "Another goal");
  await expect(
    f.tool(turn, "cadence_deliver", planWithoutIds()),
  ).rejects.toThrow("stale");
  const nextStart = await f.tool(next, "cadence_deliver", planWithoutIds());
  expect(f.proposals.get(String(nextStart.runId))?.plan.investigations).toEqual(
    [],
  );
  await f.settle(next);
  await f.settle(independent);
});

it("does not submit, inject, or consume a design whose anchor is outside the current branch", async () => {
  const f = fixture(),
    id = randomUUID();
  const first = f.send(id, "enter");
  await f.settle(first);
  const base = f.leaves.get(id)!;

  // Publish design on Branch A
  const branchA = f.send(id, "message", "branch A", base);
  await f.tool(branchA, "cadence_design", {
    questions: designQuestionsFixture,
    next: "deliver",
  });
  await f.settle(branchA);
  const branchALeaf = f.leaves.get(id)!;
  const designId = f.cw.records.state(id).design!.id;

  // Switch to Branch B (from base, excluding branchA's anchor) and type "按你推荐的来"
  const branchB = f.send(id, "message", "按你推荐的来", base);
  expect(f.cw.records.state(id).design?.submitted).toBe(false);
  expect(f.context(branchB)).not.toContain(designId);
  expect(await f.tool(branchB, "cadence_status", {})).not.toHaveProperty(
    "design",
  );
  const refused = await f.tool(branchB, "cadence_deliver", designPlan());
  expect(refused).toMatchObject({ refused: "invalid-plan" });
  expect(f.runs.size).toBe(0);
  await f.settle(branchB);

  // Returning to Branch A still preserves and submits Branch A's design cleanly
  const backOnA = f.send(id, "message", "按你推荐的来", branchALeaf);
  expect(f.cw.records.state(id).design?.submitted).toBe(true);
  const delivered = await f.tool(backOnA, "cadence_deliver", designPlan());
  expect(delivered.status).toBe("running");
  expect(f.runs.size).toBe(1);
  await f.settle(backOnA);
});

it("pre-upgrade submitted design alongside pending proposal stays read-only and never instructs direct delivery", async () => {
  const f = fixture(),
    id = randomUUID();
  const first = f.send(id, "enter");
  await f.settle(first);
  const state = f.cw.records.state(id);
  const draft = newDesign(randomUUID(), { questions: designQuestionsFixture });
  const design = reviseDesign(draft, [], true);
  const legacyProposal = {
    id: randomUUID(),
    epoch: f.model.epoch,
    cwd: "/project",
    digest: "a".repeat(64),
    observation: "b".repeat(64),
    model: f.model,
    plan: plan(),
  };
  plant(f.root, id, {
    ...state,
    proposal: legacyProposal,
    design,
    designSubmission: {
      conversationId: id,
      commandId: first,
      designId: design.id,
      designRevision: design.revision,
      status: "ready",
      sourceProposalId: legacyProposal.id,
      proposalId: legacyProposal.id,
      leaf: f.leaves.get(id),
      digest: legacyProposal.digest,
    },
  });

  const reviewTurn = f.send(id, "message", "Review this only. No changes.");
  const ctx = f.context(reviewTurn);
  expect(ctx).not.toContain("Submitted design is ready for implementation");
  expect(ctx).toContain("Archived pre-upgrade design");
  expect(ctx).toContain("Archived pre-upgrade plan");
  // Attempting to reference the legacy pre-upgrade design's forQuestions is refused (not treated as active delivery answers)
  const refused = await f.tool(reviewTurn, "cadence_deliver", designPlan());
  expect(refused).toMatchObject({ refused: "invalid-plan" });
  expect(f.runs.size).toBe(0);
  await f.settle(reviewTurn);
});

it("a new batch on a sibling branch does not inherit answers to identical questions", async () => {
  const f = fixture(),
    id = randomUUID();
  const enter = f.send(id, "enter");
  await f.settle(enter);
  const base = f.leaves.get(id)!;
  const a = f.send(id, "message", "first branch");
  await f.tool(a, "cadence_design", { questions: designQuestionsFixture });
  await f.settle(a);
  const submitted = f.send(id, "message", "按你推荐的来");
  await f.settle(submitted);
  expect(f.cw.records.state(id).design?.answers).toHaveLength(2);
  const b = f.send(id, "message", "second branch", base);
  await f.tool(b, "cadence_design", { questions: designQuestionsFixture });
  expect(f.cw.records.state(id).design?.answers).toEqual([]);
  await f.settle(b);
});

it("mid-turn steer on the same branch still observes the pending Design published in this turn (cannot bypass design-pending)", async () => {
  const f = fixture(),
    id = randomUUID();
  const enter = f.send(id, "enter");
  await f.settle(enter);
  const h0 = f.leaves.get(id)!;

  // Start a turn at H0 -> U1 publishes a Design anchored at U1.
  const turn = f.send(id, "message", "explore choices", h0);
  const published = await f.tool(turn, "cadence_design", {
    questions: designQuestionsFixture,
  });
  expect(published.designId).toBeTruthy();
  const u1 = f.cw.records.state(id).design!.anchor!.entry;

  // Simulate a steer message U2 appended as a descendant of U1 within the SAME
  // live turn (while turn's c.head is still H0!).
  const u2 = randomUUID().slice(0, 8);
  const steerCmdId = randomUUID();
  const delivery = f.deliveries.get(turn)!;
  f.parents.set(u2, f.leaves.get(id)!);
  f.leaves.set(id, u2);
  f.deliveries.set(turn, { ...delivery, commandId: steerCmdId, user: u2 });

  // Positive case: U2 is a descendant of U1, so status sees the pending Design
  // and cadence_deliver is still blocked with design-pending.
  const status = await f.tool(turn, "cadence_status", {});
  expect((status.design as { id?: string } | undefined)?.id).toBe(
    published.designId,
  );
  const blocked = await f.tool(turn, "cadence_deliver", plan());
  expect(blocked).toMatchObject({ refused: "design-pending" });
  expect(f.runs.size).toBe(0);

  // Sibling check: an unrelated sibling entry off H0 does NOT see U1's design.
  const sibling = randomUUID().slice(0, 8);
  f.parents.set(sibling, h0);
  f.deliveries.set(turn, {
    ...delivery,
    commandId: randomUUID(),
    user: sibling,
  });
  expect((await f.tool(turn, "cadence_status", {})).design).toBeUndefined();
  expect(f.cw.records.state(id, sibling).design).toBeUndefined();
  expect(f.cw.records.state(id, u2).design?.id).toBe(published.designId);
  expect(f.cw.records.state(id, u1).design?.id).toBe(published.designId);
  await f.settle(turn);
});

it("carries browser image authorization through cadence_design(deliver) and revokes it on edit, overwrite, discuss, or ordinary message", async () => {
  const f = fixture();
  const id = randomUUID();
  const marker = "[cadence-image codex/gpt-image-2.6-sunburst openai-images]";
  const imageModel = {
    provider: "codex",
    model: "gpt-image-2.6-sunburst",
    api: "openai-images",
  };
  const caller = {
    attachmentId: randomUUID(),
    authority: "browser" as const,
    accessGeneration: 1,
  };

  // 1. Leading whitespace directive -> cadence_design(deliver) -> "按你推荐的来" -> cadence_deliver
  const t1 = f.send(id, "enter", `/cadence\n  ${marker}\n使用 working-copy`);
  await f.tool(t1, "cadence_design", {
    next: "deliver",
    questions: [designQuestionsFixture[0]],
  });
  await f.settle(t1);
  const d1 = f.cw.records.state(id).design!;
  expect(d1.imageGrant?.imageModel).toEqual(imageModel);
  expect(d1.imageGrant?.sendId).toBe(t1);

  const t2 = f.send(id, "message", "按你推荐的来");
  const r1 = await f.tool(t2, "cadence_deliver", {
    goal: "deliver via recommendations",
    spec: "Simple spec",
    delivery: "working-copy",
    checks: ['node -e "process.exit(0)"'],
  });
  expect(f.grants.get(String(r1.runId))).toEqual({
    sendId: t2,
    imageModel,
    design: {
      id: d1.id,
      revision: d1.revision + 1,
      originSendId: t1,
      digest: d1.imageGrant!.digest,
    },
  });
  await f.settle(t2);

  // 2. Revoking imageGrant via cadence-design-edit removes grant before submission
  const t3 = f.send(id, "message", `${marker}\nSecond design`);
  await f.tool(t3, "cadence_design", {
    next: "deliver",
    questions: [designQuestionsFixture[0]],
  });
  await f.settle(t3);
  const s3 = f.cw.records.state(id);
  expect(s3.design?.imageGrant?.imageModel).toEqual(imageModel);
  const revoked = f.cw.editDesign(
    {
      kind: "cadence-design-edit",
      commandId: randomUUID(),
      conversationId: id,
      revision: s3.revision,
      designId: s3.design!.id,
      answers: s3.design!.answers,
      head: f.leaves.get(id) ?? null,
      revokeImageGrant: true,
    },
    caller,
  );
  expect(revoked.kind).toBe("cadence-design-edited");
  expect(f.cw.records.state(id).design?.imageGrant).toBeUndefined();

  // 3. Overwriting an existing design with a new cadence_design without directive drops imageGrant
  const t4 = f.send(id, "message", `${marker}\nThird design`);
  await f.tool(t4, "cadence_design", {
    next: "deliver",
    questions: [designQuestionsFixture[0]],
  });
  await f.settle(t4);
  expect(f.cw.records.state(id).design?.imageGrant?.imageModel).toEqual(
    imageModel,
  );
  const t5 = f.send(id, "message", "换个需求重新问");
  await f.tool(t5, "cadence_design", {
    next: "deliver",
    questions: [designQuestionsFixture[0]],
  });
  await f.settle(t5);
  expect(f.cw.records.state(id).design?.imageGrant).toBeUndefined();

  // 4. assertNativeDelivery refuses a forged or mismatched design-bound ImageGrant
  const s5 = f.cw.records.state(id);
  f.cw.editDesign(
    {
      kind: "cadence-design-edit",
      commandId: randomUUID(),
      conversationId: id,
      revision: s5.revision,
      designId: s5.design!.id,
      answers: [{ question: "surface", option: "everywhere" }],
      head: f.leaves.get(id) ?? null,
      submit: true,
    },
    caller,
  );
  const s5Submitted = f.cw.records.state(id);
  const forgedDigest = d1.imageGrant!.digest;
  expect(() =>
    f.cw.assertNativeDelivery(
      id,
      plan(),
      s5Submitted.revision,
      { id: s5Submitted.design!.id, revision: s5Submitted.design!.revision },
      {
        sendId: randomUUID(),
        imageModel,
        design: {
          id: s5Submitted.design!.id,
          revision: s5Submitted.design!.revision,
          originSendId: t1,
          digest: forgedDigest,
        },
      },
    ),
  ).toThrow(ContractError);
});
