import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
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
import type {
  WorkflowProposal,
  WorkflowRun,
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
  type DesignTurnOutcome,
} from "../src/service/conversations.ts";
import type { ServiceCoordination } from "../src/service/coordination.ts";
import { OwnerModelChoice } from "../src/service/model-choice.ts";
import { hash, PrivateFiles } from "../src/service/private-files.ts";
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
      fromPublication: boolean;
    }
  >();
  const published = new Map<string, string>();
  const leaf = (id: string) => leaves.get(id) ?? null;
  const receipts = new Set<string>();
  const controls = new Map<string, ConversationControl>();
  const live = new Set<string>();
  const proposals = new Map<string, WorkflowProposal>();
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
      const publication = control?.publication;
      let fromPublication = false;
      if (
        publication?.source === source &&
        publication.session === input.conversationId
      )
        for (let id = input.head; id; id = parents.get(id) ?? null)
          if (id === publication.entry) fromPublication = true;
      deliveries.set(input.commandId, {
        commandId: input.commandId,
        user,
        session: input.conversationId,
        source,
        fromPublication,
      });
      if (!fromPublication && control?.offPublicationBranch)
        control = control.offPublicationBranch();
      control?.accept(fromPublication);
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
  const detailReads: string[] = [];
  const active: WorkflowRun[] = [];
  /** Investigation identities the owner holds an answer under. */
  const recorded = new Set<string>();
  let refuseExecute: ErrorCode | undefined;
  let refuseProposal: ErrorCode | undefined;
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
  type Grant = {
    proposalId: string;
    digest: string;
    expiresAt: number;
    design: boolean;
  };
  const grants = new Map<string, Grant>();
  const expired = (grant: Grant, now: number) =>
    grant.design ? now >= grant.expiresAt : now > grant.expiresAt;
  const expireGrants = (now: number, designProposal?: string) => {
    for (const [token, grant] of grants)
      if (
        (designProposal === undefined ||
          (grant.design && grant.proposalId === designProposal)) &&
        expired(grant, now)
      )
        grants.delete(token);
  };
  const workflows = {
    proposal: (id: string) => proposals.get(id),
    detail(runId: string, stepId: string): WorkbenchResult {
      detailReads.push(runId);
      const result = results.get(stepId);
      if (!runs.get(runId)?.steps.some((step) => step.id === stepId) || !result)
        throw new ContractError("unavailable");
      return {
        kind: "file",
        path: `workflow/${runId}/${stepId}`,
        ...workflowResultDetail({ stepId, result }, project.secrets?.() ?? []),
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
    hasGrant(token, proposalId, digest, now) {
      const grant = grants.get(token);
      if (!grant) return false;
      if (expired(grant, now)) {
        if (grant.design) expireGrants(now, grant.proposalId);
        else grants.delete(token);
        return false;
      }
      return grant.proposalId === proposalId && grant.digest === digest;
    },
    discardGrant(token) {
      grants.delete(token);
    },
    command(commandId, _epoch, r, options = {}): WorkbenchResult {
      if (r.action === "propose") {
        if (!("goal" in r.plan) && !project.continuation)
          throw Error("Expected a full plan");
        if (refuseProposal) throw new ContractError(refuseProposal);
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
        return {
          kind: "workflow",
          commandId,
          response: { type: "proposal", proposal },
        };
      }
      if (r.action === "prepare") {
        const proposal = proposals.get(r.proposalId);
        if (!proposal || proposal.digest !== r.digest)
          throw new ContractError("stale");
        const now = Date.now();
        expireGrants(now);
        const deadline = options.designGrantDeadline;
        if (deadline != null && now >= deadline)
          throw new ContractError("expired-grant");
        const grant = randomUUID();
        const expiresAt = Math.min(now + 120000, deadline ?? Infinity);
        options.beforeAdmission?.();
        grants.set(grant, {
          proposalId: proposal.id,
          digest: proposal.digest,
          expiresAt,
          design: deadline !== undefined,
        });
        return {
          kind: "workflow",
          commandId,
          response: { type: "grant", proposal, grant, expiresAt },
        };
      }
      if (r.action === "cancel") return workflows.view(r.runId);
      if (r.action === "execute") {
        if (refuseExecute) throw new ContractError(refuseExecute);
        if (!workflows.hasGrant(r.grant, r.proposalId, r.digest, Date.now()))
          throw new ContractError("expired-grant");
        options.beforeAdmission?.();
        workflows.discardGrant(r.grant);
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
  } satisfies Pick<Workflows, "hasGrant" | "discardGrant" | "command"> &
    Record<string, unknown>;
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
        approvalHead: (id: string, commandId: string) => {
          if (turns.get(id)?.at(-1) !== commandId)
            throw new ContractError("stale");
          return leaf(id);
        },
        liveFor: (id: string) => {
          const commandId = turns.get(id)?.at(-1);
          return commandId && live.has(commandId) ? { commandId } : undefined;
        },
        designLeafSeal: (id: string, turn: string, leaf: string) =>
          turns.get(id)?.at(-1) === turn && leaves.get(id) === leaf
            ? "c".repeat(64)
            : undefined,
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
  const received = new Map<string, { proposalId: string; digest: string }>();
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
      published.set(value.designId, entry);
    }
    if (name === "cadence_plan" || name === "cadence_design") {
      if (
        typeof value.proposalId === "string" &&
        typeof value.digest === "string"
      )
        received.set(turn, {
          proposalId: value.proposalId,
          digest: value.digest,
        });
      else received.delete(turn);
    }
    return value;
  };
  const settle = async (
    turn: string,
    outcome: DesignTurnOutcome = {
      status: "completed",
      source: deliveries.get(turn)!.source,
      fileSeal: "c".repeat(64),
      leaf: leaves.get(deliveries.get(turn)!.session)!,
      planReceipt: received.get(turn),
    },
  ) => {
    await controls.get(turn)?.settle((origin, id) => {
      const entry = published.get(id);
      return entry
        ? {
            publication: {
              entry,
              session: deliveries.get(turn)!.session,
              source: origin.source,
            },
          }
        : undefined;
    });
    controls.get(turn)?.finishDesign?.(outcome);
    live.delete(turn);
  };
  return {
    cw,
    proposals,
    model,
    root,
    files,
    owner,
    links,
    turns,
    leaves,
    live,
    runs,
    results,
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
    refuseProposal(code?: ErrorCode) {
      refuseProposal = code;
    },
    refuseExecute(code?: ErrorCode) {
      refuseExecute = code;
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
    expect(state).toMatchObject({ enabled: true, proposal: null });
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
    expect(() =>
      f.cw.approval(
        {
          kind: "cadence-prepare",
          commandId: randomUUID(),
          conversationId: id,
          revision: state.revision,
          proposalId: randomUUID(),
          digest: hash("x"),
        },
        caller,
      ),
    ).toThrow(UnacceptedConversationCommand);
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

it("a displayed plan survives discussion and another conversation's implementation does not block research", async () => {
  const f = fixture();
  const id = randomUUID();
  let turn = f.send(id, "enter", "/cadence plan");
  const implementation = randomUUID();
  f.runs.set(implementation, f.run(implementation, "implementing"));
  f.active.push(f.runs.get(implementation) as WorkflowRun);
  // Another workflow does not block publishing; approval re-binds observation.
  const published = await f.tool(turn, "cadence_plan", plan());
  expect(published).toMatchObject({ proposalId: expect.any(String) });
  const concurrent = await f.tool(turn, "cadence_research", {
    goal: "g",
    questions: ["q"],
  });
  expect(concurrent).toMatchObject({
    id: expect.any(String),
    status: "running",
  });
  const invalid = await f.tool(turn, "cadence_plan", { ...plan(), checks: [] });
  expect(invalid).toMatchObject({ refused: "invalid-plan" });
  // The refusal names the field and asks for the same plan again, corrected.
  expect(invalid.notice).toMatch(/^checks: needs at least one/u);
  expect(invalid.notice).toContain("publish the same plan again in this turn");
  const repeated = await f.tool(turn, "cadence_plan", {
    ...plan(),
    checks: [],
  });
  expect(repeated.notice).toMatch(/unchanged.*checks:/i);
  expect(invalid.notice).not.toMatch(/byte limit|trim redundant wording/u);
  await f.settle(turn);
  const proposal = f.cw.records.state(id).proposal;
  expect(proposal?.id).toBe(published.proposalId);
  // Independent investigations can also overlap.
  f.active.splice(0, 1, f.run(randomUUID(), "research"));
  turn = f.send(id, "message", "what does task b do?");
  expect(f.cw.records.state(id).proposal).toEqual(proposal);
  const research = await f.tool(turn, "cadence_research", {
    goal: "g",
    questions: ["q"],
  });
  expect(research).toMatchObject({
    id: expect.any(String),
    questions: [{ question: 1, status: "not-asked" }],
  });
  expect(f.cw.records.state(id).runs).toHaveLength(2);
  await f.settle(turn);
  f.send(id, "exit", "exit cadence");
  expect(f.cw.records.state(id)).toMatchObject({
    enabled: false,
    proposal: null,
  });
});

it("one browser Send can investigate more than two batches and still publish a plan", async () => {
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
  expect(await f.tool(turn, "cadence_plan", planWithoutIds())).toMatchObject({
    proposalId: expect.any(String),
  });
  expect(f.cw.records.state(id).proposal?.plan).toEqual(plan());
  await f.settle(turn);
  expect(() => f.send(id)).not.toThrow();
});

it("a refused plan names the field at fault and is never steered into a smaller plan", async () => {
  const f = fixture();
  const id = randomUUID();
  const turn = f.send(id, "enter", "/cadence plan");
  const instructions = f.instructions(turn);
  expect(instructions).toContain("fix that exact field and retry");
  expect(instructions).toContain("There is one plan:");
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
  // A research step's own id names the same investigation identity.
  const byStep = await f.tool(turn, "cadence_plan", withInvestigation(step));
  expect(byStep).toMatchObject({ proposalId: expect.any(String) });
  expect(f.cw.records.state(id).proposal?.plan.investigations).toEqual([
    step.slice("research-2-".length),
  ]);
  expect(
    await f.tool(turn, "cadence_plan", withInvestigation(investigation)),
  ).toMatchObject({ proposalId: expect.any(String) });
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
    const refused = await f.tool(turn, "cadence_plan", args);
    expect(refused, JSON.stringify(refused)).toMatchObject({
      refused: "invalid-plan",
    });
    expect(refused.notice).toMatch(said);
    expect(refused.notice).toContain(
      "without dropping user requirements, splitting or reducing the plan",
    );
    expect(refused.notice).not.toContain("oversize");
  }
  await f.settle(turn);
});

it("a plan may leave out what is empty, and an investigation takes what a model plausibly sends", async () => {
  const f = fixture();
  const id = randomUUID();
  const turn = f.send(id, "enter", "/cadence plan");
  const full = plan();
  // What the owner binds itself when it publishes (dependency links, the
  // repository's declared builds) stays out of what the coordinator gave.
  const { links: _links, build: _build, ...expectedWithoutLinks } = full;
  const brief = {
    goal: full.goal,
    design: full.design,
    acceptance: full.acceptance,
    checks: full.checks,
    delivery: full.delivery,
    assumptions: null,
  };
  expect(await f.tool(turn, "cadence_plan", brief)).toMatchObject({
    proposalId: expect.any(String),
    redacted: false,
  });
  expect(f.cw.records.state(id).proposal?.plan).toEqual({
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

it("scopes continuation diagnostics to the conversation and summarizes bound changes without publishing raw edits in the receipt", async () => {
  const path = "tests/spawn.js";
  const continuation: NonNullable<WorkflowProposal["continuation"]> = {
    runId: randomUUID(),
    base: "a".repeat(40),
    digest: hash("seed"),
    agreement: hash("terms"),
    baseline: hash("baseline"),
    files: [path, "product.js", "removed"],
    deleted: ["removed"],
    frozen: [path],
    amendment: {
      kind: "frozen-test-defect" as const,
      reason: "format",
      evidence: "trace",
      preservation: "same values",
      changes: [{ path, oldText: "before-literal", newText: "after-literal" }],
    },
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
    frozen: 1,
    changes: { added: 1, changed: 1, deleted: 1 },
    suggestion: { reason: "format", replacements: 1 },
  };
  const request = { runId: run.id, continuation: true };
  expect(await f.tool(turn, "cadence_status", request)).toMatchObject({
    candidate: true,
    preservedFiles: 3,
    frozenFiles: 1,
    changes: run.retained.changes,
    suggestion: run.retained.suggestion,
  });
  const other = f.send(randomUUID(), "enter", "/cadence");
  expect(await f.tool(other, "cadence_status", request)).toMatchObject({
    refused: "invalid",
  });
  const receipt = await f.tool(turn, "cadence_plan", { continueFrom: run.id });
  expect(receipt.continuation).toMatchObject({
    runId: run.id,
    preservedFiles: 3,
    frozenFiles: 1,
    deletedFiles: 1,
    replacements: 1,
  });
  expect(JSON.stringify(receipt)).not.toContain("before-literal");
  expect(
    (await f.tool(turn, "cadence_status", { proposal: true })).text,
  ).toContain("before-literal");
  expect(f.runs.size).toBe(1);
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
    hint: expect.stringContaining("cadence_status"),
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
  const published = await f.tool(turn, "cadence_plan", planWithoutIds());
  const proposal = f.cw.records.state(id).proposal!;
  expect(published).toMatchObject({
    proposalId: proposal.id,
    digest: proposal.digest,
    redacted: false,
  });
  expect(proposal.plan).toEqual({
    ...plan(),
    investigations: [child, original],
  });
  const shown = await f.tool(turn, "cadence_status", { proposal: true });
  expect(shown.text).toContain(
    `## Prior investigations\n${child}\n${original}\n`,
  );
  expect([...f.runs.keys()]).toEqual([result.id]);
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
  const explicitFirst = { ...question.result, offset: 0, digest: "" };
  const initial = await f.tool(turn, "cadence_status", explicitFirst);
  expect(initial).toMatchObject({
    offset: 0,
    next: { digest: initial.digest },
  });
  expect(await f.tool(turn, "cadence_status", explicitFirst)).toEqual(initial);
  let request: Record<string, unknown> = explicitFirst;
  let retained = "";
  let first: Record<string, unknown> | undefined;
  for (;;) {
    const page = await f.tool(turn, "cadence_status", request);
    first ??= page;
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
    if (!page.next) break;
    request = page.next as Record<string, unknown>;
  }
  expect(JSON.parse(retained).result.text).toContain(
    "requested conclusion is at the end",
  );
  expect(f.runs.size).toBe(1);
  const other = randomUUID();
  f.runs.set(other, f.run(other, "research"));
  const reads = f.detailReads.length;
  expect(
    await f.tool(turn, "cadence_status", { runId: other, stepId }),
  ).toMatchObject({ refused: "invalid" });
  expect(f.detailReads.length).toBe(reads);
  expect(
    await f.tool(turn, "cadence_status", { ...question.result, offset: 1 }),
  ).toMatchObject({ refused: "invalid" });
  expect(
    await f.tool(turn, "cadence_status", { ...question.result, offset: 1 }),
  ).toMatchObject({ restarted: true, offset: 0, next: first!.next });
  secrets.push("requested conclusion");
  expect(await f.tool(turn, "cadence_status", first!.next)).toMatchObject({
    refused: "changed-result",
  });
  const fresh = await f.tool(turn, "cadence_status", question.result);
  expect(fresh.digest).not.toBe(first!.digest);
  expect(
    await f.tool(turn, "cadence_status", {
      ...question.result,
      stepId: "unknown",
    }),
  ).toMatchObject({ refused: "unavailable" });
  for (const offset of [-1, 0.5, Number.MAX_SAFE_INTEGER])
    expect(
      await f.tool(turn, "cadence_status", {
        ...question.result,
        offset,
        digest: fresh.digest,
      }),
    ).toMatchObject({ refused: "invalid" });
  f.results.set(stepId, {
    text: "Whole retained answer",
    output: "",
    truncated: false,
  });
  expect(await f.tool(turn, "cadence_status", question.result)).toMatchObject({
    limited: false,
    next: null,
  });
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

it("approval admits before consuming the plan: a definite refusal keeps it, and only one tab admits", async () => {
  const f = fixture();
  const id = randomUUID();
  const turn = f.send(id, "enter", "/cadence plan");
  await f.tool(turn, "cadence_plan", plan());
  await f.settle(turn);
  const approve = async (refuse?: ErrorCode) => {
    const s = f.cw.records.state(id);
    if (!s.proposal) throw Error("proposal");
    const base = {
      conversationId: id,
      revision: s.revision,
      proposalId: s.proposal.id,
      digest: s.proposal.digest,
    };
    const grant = f.cw.approval(
      { kind: "cadence-prepare", commandId: randomUUID(), ...base },
      caller,
    );
    if (grant.kind !== "cadence-grant") throw Error("grant");
    f.refuseExecute(refuse);
    return { ...base, kind: "cadence-approve" as const, grant: grant.grant };
  };
  const refused = await approve("stale");
  expect(() =>
    f.cw.approval({ ...refused, commandId: randomUUID() }, caller),
  ).toThrow("stale");
  expect(f.cw.records.state(id).proposal?.id).toBe(refused.proposalId);
  expect(f.cw.records.state(id).runs).toEqual([]);
  expect(f.runs.size).toBe(0);
  // Two tabs with separate grants: the first admission bumps the revision.
  const tab1 = await approve(),
    tab2 = await approve();
  const runId = randomUUID();
  expect(f.cw.approval({ ...tab1, commandId: runId }, caller)).toMatchObject({
    kind: "workflow",
    commandId: runId,
  });
  expect(() =>
    f.cw.approval({ ...tab2, commandId: randomUUID() }, caller),
  ).toThrow(UnacceptedConversationCommand);
  expect(f.cw.records.state(id)).toMatchObject({
    proposal: null,
    runs: [runId],
  });
  // The same approval command observes its run instead of executing again.
  expect(f.cw.approval({ ...tab1, commandId: runId }, caller)).toMatchObject({
    kind: "workflow",
    commandId: runId,
  });
  expect(f.runs.size).toBe(1);
  f.active.push(f.runs.get(runId) as WorkflowRun);
  // The same conversation cannot replace its accepted task. Another
  // conversation still publishes and prepares its independent plan.
  const followup = f.send(id);
  expect(
    await f.tool(followup, "cadence_research", {
      goal: "another goal",
      questions: ["q"],
    }),
  ).toMatchObject({ refused: "checkout-busy" });
  await f.tool(followup, "cadence_plan", plan());
  await f.settle(followup);
  await expect(approve()).rejects.toThrow("conflict");
  const other = randomUUID();
  const otherTurn = f.send(other, "enter", "/cadence parallel");
  await f.tool(otherTurn, "cadence_plan", plan());
  await f.settle(otherTurn);
  const state = f.cw.records.state(other);
  expect(
    f.cw.approval(
      {
        kind: "cadence-prepare",
        commandId: randomUUID(),
        conversationId: other,
        revision: state.revision,
        proposalId: state.proposal!.id,
        digest: state.proposal!.digest,
      },
      caller,
    ),
  ).toMatchObject({ kind: "cadence-grant" });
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

it("a refusal before admission never consumes the browser grant", async () => {
  const f = fixture();
  const id = randomUUID();
  const turn = f.send(id, "enter", "/cadence plan");
  await f.tool(turn, "cadence_plan", plan());
  await f.settle(turn);
  const s = f.cw.records.state(id);
  if (!s.proposal) throw Error("proposal");
  const base = {
    conversationId: id,
    revision: s.revision,
    proposalId: s.proposal.id,
    digest: s.proposal.digest,
  };
  const prepared = f.cw.approval(
    { kind: "cadence-prepare", commandId: randomUUID(), ...base },
    caller,
  );
  if (prepared.kind !== "cadence-grant") throw Error("grant");
  const approve = { ...base, kind: "cadence-approve" as const };
  const grant = prepared.grant;
  // Another attachment presenting the grant is refused without consuming it.
  expect(() =>
    f.cw.approval(
      { ...approve, grant, commandId: randomUUID() },
      { ...caller, attachmentId: randomUUID() },
    ),
  ).toThrow(UnacceptedConversationCommand);
  // The recent 200-run projection is not an admission cap. Its oldest link
  // remains in the independent link store; the grant remains exact.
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
  const runId = randomUUID();
  expect(
    f.cw.approval({ ...approve, grant, commandId: runId }, caller),
  ).toMatchObject({ kind: "workflow", commandId: runId });
  // Admission consumes it: the same grant cannot admit a second command.
  expect(() =>
    f.cw.approval({ ...approve, grant, commandId: randomUUID() }, caller),
  ).toThrow();
  expect(f.runs.size).toBe(1);
  expect(f.cw.records.state(id).runs).toHaveLength(200);
  expect(f.cw.records.state(id).runs.at(-1)).toBe(runId);
  // Historical links are no longer an activity attribution index. They remain
  // untouched; the owner's immutable execution context supplies live attribution.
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
    /could not be read just now/u,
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

it("only a submitted plan binds answers; editing a custom answer retires the plan and grant", async () => {
  const f = fixture(),
    id = randomUUID(),
    start = f.send(id, "enter");
  const questions = designQuestionsFixture.map((q) => ({
    ...q,
    options: q.options.map((o) => ({
      ...o,
      outcome: { result: `Apply ${o.label}`, conditions: [q.acceptance] },
    })),
  }));
  expect(
    await f.tool(start, "cadence_design", {
      questions,
      agreement: { ...plan(), outcomes: [] },
    }),
  ).toMatchObject({
    refused: "invalid",
    notice: expect.stringMatching(/agreement:.*cadence_plan/),
  });
  expect(await f.tool(start, "cadence_design", { questions })).toMatchObject({
    refused: "invalid",
    notice: expect.stringMatching(
      /questions\[0\].options\[0\].outcome:.*cadence_plan/,
    ),
  });
  expect(
    await f.tool(start, "cadence_design", {
      questions: designQuestionsFixture,
    }),
  ).toMatchObject({ designId: expect.any(String) });
  await f.settle(start);
  const read = () => f.cw.records.state(id);
  const edit = (
    answers: NonNullable<ReturnType<typeof read>["design"]>["answers"],
  ) =>
    f.cw.editDesign(
      {
        kind: "cadence-design-edit",
        commandId: randomUUID(),
        conversationId: id,
        revision: read().revision,
        designId: read().design!.id,
        answers,
      },
      caller,
    );
  edit([
    { question: "surface", option: "everywhere" },
    { question: "motion", option: "quiet" },
  ]);
  expect(read().proposal).toBeNull();
  edit([
    { question: "surface", option: "frames" },
    { question: "motion", option: "quiet" },
  ]);
  expect(read().proposal).toBeNull();
  expect(read().designSubmission).toBeUndefined();
  const draft = read().design!;
  const submitted = f.send(
    id,
    "design",
    designSummary(reviseDesign(draft, draft.answers, true)),
  );
  await f.tool(submitted, "cadence_plan", designPlan());
  expect(read().proposal).toBeNull();
  await f.settle(submitted);
  const ready = read();
  expect(ready.designSubmission).toMatchObject({
    status: "ready",
    commandId: submitted,
    designRevision: ready.design?.revision,
  });
  expect(ready.proposal?.plan.outcomes?.[0].choices).toEqual([
    "Where should glass appear? — Frames",
    "Which motion? — Quiet",
  ]);
  const binding = {
    conversationId: id,
    revision: ready.revision,
    proposalId: ready.proposal!.id,
    digest: ready.proposal!.digest,
  };
  const grant = f.cw.approval(
    { kind: "cadence-prepare", commandId: randomUUID(), ...binding },
    caller,
  );
  if (grant.kind !== "cadence-grant") throw Error("grant");
  edit([
    { question: "surface", option: "frames" },
    { question: "motion", other: "no animations" },
  ]);
  expect(read().proposal).toBeNull();
  expect(read().design?.submitted).toBe(false);
  expect(() =>
    f.cw.approval(
      {
        kind: "cadence-approve",
        commandId: randomUUID(),
        ...binding,
        grant: grant.grant,
      },
      caller,
    ),
  ).toThrow();
  expect(f.turns.get(id)).toEqual([start, submitted]);
  expect(f.runs.size).toBe(0);
});

it("a batch survives refresh, refuses stale edits and grants, and starts no work on submission", async () => {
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
  // A strict provider supplied both empty strings on every independent question.
  expect(
    await f.tool(start, "cadence_design", {
      questions: [
        { ...firstQuestion, when: { question: "", option: "" } },
        dependent,
        { ...lastQuestion, when: null },
      ],
    }),
  ).toMatchObject({ designId: expect.any(String) });
  await f.tool(start, "cadence_research", question);
  expect(read().design?.investigations).toEqual([prior]);
  expect(read().design?.questions).toEqual(designQuestionsFixture);
  expect(read().design?.at).toEqual(expect.any(Number));
  expect(await f.tool(start, "cadence_plan", plan())).toMatchObject({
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
  // Verify through ServiceClient.workbenchCommand so commandId correlation is enforced end-to-end.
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
  expect(f.turns.get(id)).toEqual([start]);
  expect(() => f.send(id, "design", "stale client summary")).toThrow("stale");
  const submitted = f.send(
    id,
    "design",
    designSummary(reviseDesign(changed, changed.answers, true)),
  );
  expect(read().design?.submitted).toBe(true);
  const submittedCard = read().design!;
  const { source, ...visiblePublication } = submittedCard.publication!;
  expect(source).toBeDefined();
  expect((await f.tool(submitted, "cadence_status", {})).design).toEqual({
    ...submittedCard,
    publication: visiblePublication,
  });
  expect(f.instructions(submitted)).not.toContain("Keep keyboard focus still");
  expect(f.instructions(submitted)).toContain("开始实施");
  expect(f.instructions(submitted)).not.toMatch(
    /按计划实施|exact approval phrase|Implement button/u,
  );
  expect(f.instructions(start)).not.toMatch(/按计划实施|exact approval phrase/);
  for (const term of ["1–3", "2–4", "开始实施", "cadence_plan"])
    expect(f.instructions(start)).toContain(term);
  // Submitted design choices are projected directly into working memory so the
  // coordinator does not need an extra cadence_status round-trip.
  expect(f.context(submitted)).toContain(
    "Custom answer: Keep keyboard focus still",
  );
  expect(f.context(submitted)).toContain("Selected: Frames (frames)");
  expect(f.runs.size).toBe(2); // Submission did not execute anything.
  await f.tool(submitted, "cadence_research", {
    ...question,
    questions: ["q", "extra"],
  });
  expect(
    await f.tool(submitted, "cadence_plan", {
      ...planWithoutIds(),
      checks: [],
    }),
  ).toMatchObject({ refused: "invalid-plan" });
  expect(read().proposal).toBeNull();
  expect(read().design?.investigations).toEqual([prior]);
  expect(
    await f.tool(submitted, "cadence_plan", planWithoutIds()),
  ).toMatchObject({
    refused: "invalid-plan",
    notice: expect.stringContaining("outcomes:"),
  });
  expect(read().design?.investigations).toEqual([prior]);
  for (const ids of [["surface"], ["surface", "blur"], []]) {
    const attempt = designPlan();
    attempt.outcomes[0].forQuestions = ids;
    expect(await f.tool(submitted, "cadence_plan", attempt)).toMatchObject({
      refused: "invalid-plan",
      notice: expect.stringContaining("outcomes"),
    });
    expect(read().proposal).toBeNull();
  }
  const published = await f.tool(
    submitted,
    "cadence_plan",
    planWithoutIds(designPlan()),
  );
  const pending = read();
  expect(pending).toMatchObject({
    proposal: null,
    designSubmission: {
      status: "waiting",
      conversationId: id,
      commandId: submitted,
      designId: changed.id,
      designRevision: changed.revision + 1,
    },
  });
  expect(() =>
    f.cw.approval(
      {
        kind: "cadence-prepare",
        conversationId: id,
        commandId: randomUUID(),
        revision: pending.revision,
        proposalId: String(published.proposalId),
        digest: String(published.digest),
      },
      caller,
    ),
  ).toThrow("stale");
  await f.settle(submitted);
  const shown = read();
  expect(shown.proposal?.plan).toEqual({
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
  expect(shown.design?.investigations).toBeUndefined();
  expect([...f.runs.values()].every((run) => run.phase === "research")).toBe(
    true,
  );
  expect(shown.proposal).toMatchObject({
    id: published.proposalId,
    digest: published.digest,
  });
  expect(shown.designSubmission).toEqual({
    ...pending.designSubmission,
    status: "ready",
    fileSeal: "c".repeat(64),
    leaf: f.leaves.get(id),
    source: expect.any(String),
    sourceProposalId: published.proposalId,
    proposalId: published.proposalId,
    digest: published.digest,
  });
  expect(f.runs.size).toBe(3);
  const binding = {
    conversationId: id,
    revision: shown.revision,
    proposalId: shown.proposal!.id,
    digest: shown.proposal!.digest,
  };
  const grant = f.cw.approval(
    { kind: "cadence-prepare", commandId: randomUUID(), ...binding },
    caller,
  );
  if (grant.kind !== "cadence-grant") throw Error("grant");
  edit(shown, [{ question: "surface", other: "Opaque" }]);
  expect(read().proposal).toBeNull();
  expect(read().designSubmission).toBeUndefined();
  // A duplicate completion for the retired batch cannot republish anything.
  f.controls.get(submitted)?.finishDesign?.({
    status: "completed",
    fileSeal: "c".repeat(64),
    leaf: submitted,
    source: randomUUID(),
  });
  expect(read().proposal).toBeNull();
  expect(() =>
    f.cw.approval(
      {
        kind: "cadence-approve",
        commandId: randomUUID(),
        ...binding,
        grant: grant.grant,
      },
      caller,
    ),
  ).toThrow("stale");
  const recommended = f.send(id, "message", "按你推荐的来");
  expect(read().design?.submitted).toBe(true);
  expect(read().design?.answers).toContainEqual({
    question: "motion",
    option: "quiet",
  });
  await f.tool(recommended, "cadence_plan", planWithoutIds(designPlan()));
  await f.settle(recommended);
  expect(f.runs.size).toBe(3);
  expect(read().proposal?.plan.investigations).toEqual([]);
  const ready = read();
  const readyBinding = {
    conversationId: id,
    revision: ready.revision,
    proposalId: ready.proposal!.id,
    digest: ready.proposal!.digest,
  };
  const nextGrant = f.cw.approval(
    { kind: "cadence-prepare", commandId: randomUUID(), ...readyBinding },
    caller,
  );
  if (nextGrant.kind !== "cadence-grant") throw Error("grant");
  const approval = {
    kind: "cadence-approve" as const,
    commandId: randomUUID(),
    ...readyBinding,
    grant: nextGrant.grant,
  };
  const admitted = f.cw.approval(approval, caller);
  expect(f.cw.approval(approval, caller)).toEqual(admitted);
  expect(
    JSON.parse(
      readFileSync(
        join(f.root, id, "approvals", approval.commandId + ".json"),
        "utf8",
      ),
    ),
  ).toMatchObject({
    choices: {
      id: ready.design!.id,
      revision: ready.design!.revision,
      answersDigest: hash(canonicalJson(ready.design!.answers)),
      source:
        ready.designSubmission?.status === "ready"
          ? ready.designSubmission.source
          : "missing",
    },
  });
  expect(f.runs.size).toBe(4);
  expect(read().designSubmission).toBeUndefined();
  expect(read().proposal).toBeNull();
  expect(read().design).toBeUndefined();
  expect(() => edit(ready, [])).toThrow("stale");
});

it.each(["failed", "canceled", "unknown", "interrupted", "no-plan"] as const)(
  "a submitted design cannot expose or grant a candidate after %s",
  async (end) => {
    const f = fixture(),
      id = randomUUID(),
      start = f.send(id, "enter");
    await f.tool(start, "cadence_design", {
      questions: designQuestionsFixture,
    });
    await f.settle(start);
    const turn = f.send(id, "message", "use your recommendations");
    const candidate =
      end === "no-plan"
        ? null
        : await f.tool(turn, "cadence_plan", designPlan());
    if (end === "interrupted")
      f.live.delete(turn); // a new reader has no live original
    else
      await f.settle(
        turn,
        end === "no-plan"
          ? {
              status: "completed",
              leaf: turn,
              source: randomUUID(),
              fileSeal: "c".repeat(64),
            }
          : { status: end },
      );
    const state = f.cw.records.state(id);
    expect(state).toMatchObject({
      proposal: null,
      designSubmission: {
        status: end === "interrupted" ? "unknown" : end,
        commandId: turn,
      },
    });
    expect(f.cw.records.observe(id)).toEqual(state);
    expect(() =>
      f.cw.approval(
        {
          kind: "cadence-prepare",
          commandId: randomUUID(),
          conversationId: id,
          revision: state.revision,
          proposalId: String(candidate?.proposalId ?? randomUUID()),
          digest: String(candidate?.digest ?? hash("absent")),
        },
        caller,
      ),
    ).toThrow("stale");
    expect(f.runs.size).toBe(0);
    expect(f.turns.get(id)).toEqual([start, turn]);
  },
);

it("does not certify a staged proposal when Pi did not receive it as its final plan result", async () => {
  const f = fixture(),
    id = randomUUID(),
    start = f.send(id, "enter");
  await f.tool(start, "cadence_design", { questions: designQuestionsFixture });
  await f.settle(start);
  const turn = f.send(id, "message", "use your recommendations");
  expect(await f.tool(turn, "cadence_plan", designPlan())).toHaveProperty(
    "proposalId",
  );
  await f.settle(turn, {
    status: "completed",
    fileSeal: "c".repeat(64),
    leaf: turn,
    source: randomUUID(),
  });
  expect(f.cw.records.state(id)).toMatchObject({
    proposal: null,
    designSubmission: { status: "no-plan" },
  });
});

it.each([false, true])(
  "only the final successful publication can certify a design after a refused replacement (corrected: %s)",
  async (corrected) => {
    const f = fixture(),
      id = randomUUID(),
      start = f.send(id, "enter");
    await f.tool(start, "cadence_design", {
      questions: designQuestionsFixture,
    });
    await f.settle(start);
    const turn = f.send(id, "message", "use your recommendations");
    expect(f.instructions(turn)).toContain("开始实施");
    const first = await f.tool(turn, "cadence_plan", designPlan());
    f.refuseProposal("forbidden");
    expect(
      await f.tool(turn, "cadence_plan", {
        ...designPlan(),
        goal: "Replacement B",
      }),
    ).toMatchObject({ refused: "forbidden" });
    expect(
      await f.tool(turn, "cadence_status", { proposal: true }),
    ).toMatchObject({ proposal: null });
    f.refuseProposal();
    const last =
      corrected &&
      (await f.tool(turn, "cadence_plan", {
        ...designPlan(),
        goal: "Corrected C",
      }));
    await f.settle(turn);
    const state = f.cw.records.state(id);
    expect(state.designSubmission?.status).toBe(
      corrected ? "ready" : "no-plan",
    );
    const prepare = {
      kind: "cadence-prepare" as const,
      commandId: randomUUID(),
      conversationId: id,
      revision: state.revision,
    };
    expect(() =>
      f.cw.approval(
        {
          ...prepare,
          proposalId: String(first.proposalId),
          digest: String(first.digest),
        },
        caller,
      ),
    ).toThrow("stale");
    if (last) {
      expect(state.proposal?.id).toBe(last.proposalId);
      expect(
        f.cw.approval(
          {
            ...prepare,
            proposalId: String(last.proposalId),
            digest: String(last.digest),
          },
          caller,
        ),
      ).toMatchObject({ kind: "cadence-grant", proposal: state.proposal });
    } else expect(state.proposal).toBeNull();
    expect(f.runs.size).toBe(0);
  },
);

it("a design result binds its exact leaf and cannot become a subsequent discussion's result", async () => {
  const f = fixture(),
    id = randomUUID(),
    start = f.send(id, "enter");
  await f.tool(start, "cadence_design", { questions: designQuestionsFixture });
  await f.settle(start);
  const turn = f.send(id, "message", "use your recommendations");
  const first = await f.tool(turn, "cadence_plan", designPlan());
  const last = await f.tool(turn, "cadence_plan", {
    ...designPlan(),
    goal: "Changed result",
  });
  await f.settle(turn);
  const ready = f.cw.records.observe(id);
  expect(ready.proposal?.id).toBe(last.proposalId);
  expect(ready.proposal?.id).not.toBe(first.proposalId);
  const originalLeaf = f.leaves.get(id)!;
  f.leaves.set(id, "new-leaf");
  const retired = f.cw.records.observe(id);
  expect(retired.proposal).toBeNull();
  expect(retired.retiredProposal).toEqual(ready.proposal);
  expect(retired.designSubmission).toBeUndefined();
  expect(
    decodeWorkbenchResult({ kind: "cadence-conversation", state: retired }),
  ).toMatchObject({ state: retired });
  expect(() =>
    f.cw.approval(
      {
        kind: "cadence-prepare",
        conversationId: id,
        commandId: randomUUID(),
        revision: ready.revision,
        proposalId: String(last.proposalId),
        digest: String(last.digest),
      },
      caller,
    ),
  ).toThrow("stale");
  // Discussion alone also retires an otherwise exact ready result.
  f.leaves.set(id, originalLeaf);
  const discussion = f.send(id, "message", "Discuss the previous plan");
  await f.settle(discussion);
  const discussed = f.cw.records.state(id);
  expect(discussed.retiredProposal).toEqual(ready.proposal);
  expect(discussed.proposal).toBeNull();
  expect(discussed.designSubmission).toBeUndefined();
  expect(() =>
    f.cw.approval(
      {
        kind: "cadence-prepare",
        conversationId: id,
        commandId: randomUUID(),
        revision: discussed.revision,
        proposalId: String(last.proposalId),
        digest: String(last.digest),
      },
      caller,
    ),
  ).toThrow("stale");
  const newer = f.send(id, "message", "Discuss a replacement");
  f.controls.get(turn)?.finishDesign?.({
    status: "completed",
    leaf: turn,
    source: randomUUID(),
    fileSeal: "c".repeat(64),
  });
  expect(f.cw.records.state(id).proposal).toBeNull();
  const replacement = await f.tool(newer, "cadence_plan", plan());
  await f.settle(newer);
  expect(f.cw.records.state(id).proposal?.id).toBe(replacement.proposalId);
  expect(f.cw.records.state(id).retiredProposal).toBeUndefined();
  expect(f.cw.records.state(id).designSubmission).toBeUndefined();
  expect(f.runs.size).toBe(0);
});

it("retains an uncertified legacy agreement through discussion and new questions until a replacement plan is published", async () => {
  const f = fixture(),
    id = randomUUID(),
    start = f.send(id, "enter");
  await f.tool(start, "cadence_plan", plan());
  await f.settle(start);
  const saved = f.cw.records.state(id);
  const previous = saved.proposal!;
  const design = reviseDesign(
    newDesign(randomUUID(), { questions: designQuestionsFixture }),
    [],
    true,
  );
  plant(f.root, id, { ...saved, design }); // A submitted design record predating certificates.
  const discussion = f.send(id, "message", "Discuss these choices");
  await f.settle(discussion);
  const discussed = f.cw.records.observe(id);
  expect(discussed.proposal).toBeNull();
  expect(discussed.retiredProposal).toEqual(previous);
  expect(discussed.designSubmission).toBeUndefined();
  expect(() =>
    f.cw.approval(
      {
        kind: "cadence-prepare",
        commandId: randomUUID(),
        conversationId: id,
        revision: discussed.revision,
        proposalId: previous.id,
        digest: previous.digest,
      },
      caller,
    ),
  ).toThrow("stale");

  const more = f.send(id, "message", "Change the design");
  await f.tool(more, "cadence_design", { questions: designQuestionsFixture });
  await f.settle(more);
  expect(f.cw.records.state(id).retiredProposal).toEqual(previous);
  const submit = f.send(id, "message", "use your recommendations");
  const replacement = await f.tool(submit, "cadence_plan", {
    ...designPlan(),
    goal: "New agreement",
  });
  expect(f.cw.records.state(id).retiredProposal).toEqual(previous);
  await f.settle(submit);
  expect(f.cw.records.state(id).proposal?.id).toBe(replacement.proposalId);
  expect(f.cw.records.state(id).retiredProposal).toBeUndefined();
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
      },
      caller,
    ),
  ).toThrow("conflict");
});

it("a coordinator reads current project sections without a research run", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "read-knowledge-"));
  const doc = join(cwd, "AGENTS.md");
  writeFileSync(
    doc,
    "# Project\n## Themes\nKeep contrast. secret-canary\n## Delivery\nUnrelated detail.\n",
  );
  const f = fixture(undefined, { cwd, secrets: () => ["secret-canary"] });
  const turn = f.send(randomUUID(), "enter");
  const read = () =>
    f.tool(turn, "cadence_knowledge", { path: "AGENTS.md", section: "Themes" });
  const first = await read();
  expect(first).toMatchObject({
    section: "Themes",
    digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    limited: false,
  });
  expect(first.excerpt).toContain("Keep contrast.");
  expect(first.excerpt).not.toMatch(/secret-canary|Unrelated/);
  writeFileSync(doc, "## Themes\nPrefer solid text surfaces.");
  expect((await read()).digest).not.toBe(first.digest);
  const source = "reference.css";
  writeFileSync(
    join(cwd, source),
    "/* secret-canary */\n:root {\n  --glass-bg: light-dark(white, black);\n}\n",
  );
  const fact = await f.tool(turn, "cadence_knowledge", {
    path: source,
    match: "--glass-bg",
  });
  expect(fact).toMatchObject({
    line: 3,
    firstLine: 1,
    limited: false,
    digest: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(fact.excerpt).toContain("--glass-bg: light-dark(white, black)");
  expect(fact.excerpt).not.toContain("secret-canary");
  writeFileSync(
    join(cwd, source),
    Array.from(
      { length: 20 },
      (_, n) => `.menu-${n} { background: var(--menu-bg); }`,
    ).join("\n"),
  );
  const uses = await f.tool(turn, "cadence_knowledge", {
    path: source,
    match: "--menu-bg",
  });
  expect(uses.matchingLines).toBe(20);
  expect(uses.matches).toHaveLength(16);
  expect(uses.matches).toContainEqual({
    line: 16,
    text: ".menu-15 { background: var(--menu-bg); }",
  });
  writeFileSync(join(cwd, "auth.json"), '{"secret":"private contents"}');
  expect(
    await f.tool(turn, "cadence_knowledge", {
      path: "auth.json",
      match: "secret",
    }),
  ).not.toHaveProperty("excerpt");
  expect(
    await f.tool(turn, "cadence_knowledge", {
      path: source,
      match: "--glass-bg",
      section: "ignored",
    }),
  ).toMatchObject({ refused: "invalid" });
  // package.json can be read whole via cadence_knowledge, while section on it
  // or whole reads of arbitrary source files return actionable guidance instead
  // of claiming the file is absent.
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({
      name: "fixture-pkg",
      scripts: { verify: "node scripts/verify.mjs", note: "secret-canary" },
    }),
  );
  const pkg = await f.tool(turn, "cadence_knowledge", { path: "package.json" });
  expect(pkg).toMatchObject({
    path: "package.json",
    digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    limited: false,
  });
  expect(pkg.excerpt).toContain('"verify":"node scripts/verify.mjs"');
  expect(pkg.excerpt).not.toContain("secret-canary");
  expect(
    await f.tool(turn, "cadence_knowledge", {
      path: "package.json",
      section: "scripts",
    }),
  ).toMatchObject({
    path: "package.json",
    section: "scripts",
    notice: expect.stringContaining("Markdown"),
  });
  expect(
    await f.tool(turn, "cadence_knowledge", { path: source }),
  ).toMatchObject({
    path: source,
    notice: expect.stringContaining("match selector"),
  });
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
  // An unrelated untracked file is harmless to plan publication.
  writeFileSync(join(cwd, "unrelated"), "");
  mkdirSync(join(cwd, "web"));
  const dependency = mkdtempSync(join(tmpdir(), "private-dependency-"));
  symlinkSync(dependency, join(cwd, "node_modules"), "junction");
  const f = fixture(undefined, { cwd });
  const turn = f.send(randomUUID(), "enter");
  const read = (checkout: string[]) =>
    f.tool(turn, "cadence_knowledge", { checkout });
  const result = await read(["node_modules", "web", "web/node_modules"]);
  expect(result).toMatchObject({
    checkout: cwd,
    branch: "refs/heads/work",
    head: git("rev-parse", "HEAD"),
    entries: [
      { path: "node_modules", kind: "symlink" },
      { path: "web", kind: "directory" },
      { path: "web/node_modules", kind: "absent" },
    ],
  });
  expect(JSON.stringify(result)).not.toContain(dependency);
  expect(await read(["node_modules/inner"])).toMatchObject({
    refused: "unavailable",
    notice: expect.stringContaining("linked ancestor"),
  });
  expect(await read(["../secret"])).toMatchObject({ refused: "invalid" });
  expect(await read([".git"])).toMatchObject({ refused: "invalid" });
  git("checkout", "--quiet", "--detach", "HEAD");
  expect(await read([])).toMatchObject({ branch: null, head: result.head });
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
  const publication = complete.publication!;
  expect((await f.tool(sent, "cadence_status", {})).design).toEqual({
    ...complete,
    publication: { session: publication.session, entry: publication.entry },
  });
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
  const proposalPos = context.indexOf("Active plan proposal");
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
  writeFileSync(join(cwd, "notes.md"), "## One\nkeep\n## Two\nother\n");
  writeFileSync(join(cwd, "package.json"), '" verify "\n"verify"\n');
  mkdirSync(join(cwd, "node_modules"));
  const f = fixture(undefined, { cwd }),
    turn = f.send(randomUUID(), "enter");
  const lookup = vi.spyOn(f.cw, "knowledge");
  const padded = {
    checkout: [],
    path: "",
    section: "",
    match: "",
    investigation: "",
  };
  const call = (args: object) =>
    f.tool(turn, "cadence_knowledge", { ...padded, ...args });
  expect((await call({ path: "notes.md" })).excerpt).toContain("other");
  expect(
    (await call({ path: "notes.md", section: "One" })).excerpt,
  ).not.toContain("other");
  expect(await call({ path: "package.json", match: " verify " })).toMatchObject(
    { matchingLines: 1, match: " verify " },
  );
  expect(await call({ checkout: ["node_modules"] })).toMatchObject({
    entries: [{ path: "node_modules", kind: "directory" }],
    notice: expect.stringContaining("plan.links"),
  });
  expect(await call({ investigation: randomUUID() })).toMatchObject({
    answer: "retained fixture",
  });
  lookup.mockClear();
  for (const [args, field] of [
    [{ other: "" }, "other"],
    [{ match: "x" }, "path"],
    [{ path: "a", checkout: ["deps"] }, "checkout"],
    [{ investigation: 5 }, "investigation"],
  ] as const)
    expect(await call(args)).toMatchObject({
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
  expect(() =>
    read({ ...padded, path: "package.json", match: "verify" }),
  ).toThrow("invalid");
  expect(() => read({ checkout: [], extra: "" })).toThrow("invalid");
  expect(lookup).not.toHaveBeenCalled();
  expect(
    JSON.parse((await read({ path: "package.json", match: " verify " })).text),
  ).toMatchObject({ matchingLines: 1 });
  expect(lookup).toHaveBeenCalledOnce();
  await f.settle(turn);
});

it("an ordinary send with exitRevision atomically exits Cadence, retires plan/design, keeps runs and refuses stale or active states without effect", async () => {
  const f = fixture();
  const id = randomUUID();
  const enterTurn = f.send(id, "enter");
  // Publish a design draft and research run, submit design, then publish a plan.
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
  const planTurn = f.send(id, "message", "use all recommendations");
  await f.tool(planTurn, "cadence_plan", designPlan());
  let before = f.cw.records.state(id);
  expect(before.enabled).toBe(true);
  expect(before.design?.submitted).toBe(true);
  expect(before.proposal).toBeNull();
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

  await f.settle(planTurn);
  before = f.cw.records.state(id);
  expect(before.proposal).not.toBeNull();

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
    proposal: null,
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

it("cadence_status({ proposal: true }) paginates the full pending proposal with digest binding and handles redaction/links", async () => {
  const f = fixture(undefined, { secrets: () => ["secret-token-xyz"] });
  const id = randomUUID();
  const turn = f.send(id, "enter", "/cadence plan");
  const fields = { runId: "", stepId: "", offset: 0, digest: "" };
  expect(
    await f.tool(turn, "cadence_status", { ...fields, proposal: false }),
  ).toEqual({ runs: [] });
  expect(
    await f.tool(turn, "cadence_status", { ...fields, proposal: true }),
  ).toMatchObject({ proposal: null });
  expect(
    await f.tool(turn, "cadence_status", { ...fields, runId: randomUUID() }),
  ).toMatchObject({ refused: "invalid" });
  // Before any proposal is published, returns proposal: null.
  expect(await f.tool(turn, "cadence_status", { proposal: true })).toEqual({
    proposal: null,
    notice: "No current pending proposal.",
  });
  // Publish a large proposal (> 8192 UTF-16 units) with links.
  const bigDesign = `${"Detailed architecture section. ".repeat(350)}END-OF-DESIGN`;
  const published = await f.tool(turn, "cadence_plan", {
    ...plan(),
    design: bigDesign,
    links: [{ path: "node_modules", placement: "worktree" }],
  });
  expect(published).toMatchObject({
    proposalId: expect.any(String),
    redacted: false,
    links: [{ path: "node_modules", placement: "worktree" }],
    checks: expect.any(Array),
    build: expect.any(Array),
  });
  const pages: string[] = [];
  let cursor: Record<string, unknown> = { proposal: true };
  let firstDigest = "";
  for (let i = 0; i < 8; i++) {
    const page = await f.tool(turn, "cadence_status", cursor);
    expect(page.proposalId).toBe(published.proposalId);
    if (i === 0) firstDigest = String(page.digest);
    pages.push(String(page.text));
    if (!page.next) break;
    expect(page.hint).toContain("next unchanged");
    cursor = page.next as Record<string, unknown>;
  }
  expect(pages.length).toBeGreaterThan(1);
  const full = pages.join("");
  expect(full).toContain("END-OF-DESIGN");
  expect(full).toContain("[worktree] node_modules -> node_modules");
  // Replacing the proposal invalidates the earlier pagination digest.
  await f.tool(turn, "cadence_plan", {
    ...plan(),
    goal: "Updated goal after discussion",
  });
  expect(
    await f.tool(turn, "cadence_status", {
      proposal: true,
      offset: 100,
      digest: firstDigest,
    }),
  ).toMatchObject({ refused: "changed-result" });
  // Optional proposal: false or undefined behaves identically to omitting proposal,
  // while non-boolean values are still refused.
  expect(await f.tool(turn, "cadence_status", { proposal: false })).toEqual({
    runs: [],
  });
  expect(await f.tool(turn, "cadence_status", { proposal: undefined })).toEqual(
    { runs: [] },
  );
  expect(
    await f.tool(turn, "cadence_status", { proposal: "yes" }),
  ).toMatchObject({ refused: "invalid" });
  await f.settle(turn);
});

it("concurrent research batches publish in admission order; explicit lists never get repaired or replaced", async () => {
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
  const published = await f.tool(turn, "cadence_plan", planWithoutIds());
  const state = f.cw.records.state(id);
  expect(state.proposal?.id).toBe(published.proposalId);
  expect(state.proposal?.plan).toEqual({
    ...plan(),
    investigations: [first, second],
  });
  const typo = `${second[0] === "0" ? "1" : "0"}${second.slice(1)}`;
  expect(
    await f.tool(turn, "cadence_plan", {
      ...plan(),
      investigations: [first, typo],
    }),
  ).toMatchObject({
    refused: "invalid-plan",
    notice: expect.stringContaining(
      `investigations[1]: no answer is recorded under "${typo}"`,
    ),
  });
  expect(f.cw.records.state(id)).toEqual(state);
  for (const investigations of [[second], []]) {
    await f.tool(turn, "cadence_plan", { ...plan(), investigations });
    expect(f.cw.records.state(id).proposal?.plan).toEqual({
      ...plan(),
      investigations,
    });
  }
  await f.settle(turn);
});

it("an unchanged rejected plan is validated again when its evidence becomes available", async () => {
  const id = randomUUID();
  const f = fixture(async (run) => {
    run.status = "completed";
    run.steps = [recordedStep(id)];
  });
  const turn = f.send(randomUUID(), "enter");
  const publish = () =>
    f.tool(turn, "cadence_plan", { ...plan(), investigations: [id] });
  expect(await publish()).toMatchObject({ refused: "invalid-plan" });
  expect((await publish()).notice).toMatch(/unchanged.*investigations/i);
  await f.tool(turn, "cadence_research", question);
  expect(await publish()).toMatchObject({ proposalId: expect.any(String) });
  await f.settle(turn);
});

it("a browser design keeps both research batches even when the plan will exceed its reference limit", async () => {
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
    await f.tool(confirm, "cadence_plan", planWithoutIds(designPlan())),
  ).toMatchObject({
    refused: "invalid-plan",
    notice: expect.stringContaining("investigations: has 33 entries"),
  });
  expect(f.cw.records.state(id).design?.investigations).toEqual(ids);
  await f.settle(confirm);
});

it.each(["recommend", "new goal", "replacement", "other branch"])(
  "binds a design's answers only to its submitting send (%s)",
  async (scenario) => {
    const prior = randomUUID();
    const f = fixture(async (run) => {
      run.status = "completed";
      run.steps = [recordedStep(prior)];
    });
    const id = randomUUID();
    const root = f.send(id, "enter");
    await f.settle(root);
    const start = f.send(id);
    await f.tool(start, "cadence_research", question);
    const card = { questions: designQuestionsFixture };
    const { designId } = await f.tool(start, "cadence_design", card);
    await f.settle(start);
    let turn = f.send(
      id,
      "message",
      "按你推荐的来",
      scenario === "other branch" ? root.slice(0, 8) : undefined,
    );
    if (scenario === "new goal") {
      await f.settle(turn); // Confirmed the card but published nothing in response.
      turn = f.send(
        id,
        "message",
        "Plan an unrelated change instead",
        root.slice(0, 8),
      );
      expect(f.cw.records.state(id).design).toMatchObject({
        id: designId,
        submitted: true,
        investigations: [prior],
      });
    } else if (scenario === "replacement") {
      const replacement = await f.tool(turn, "cadence_design", card);
      expect(replacement.designId).not.toEqual(designId);
      expect(f.cw.records.state(id).design?.investigations).toBeUndefined();
      await f.settle(turn);
      turn = f.send(id, "message", "按你推荐的来");
    }
    const publish = async () => {
      const result = await f.tool(
        turn,
        "cadence_plan",
        planWithoutIds(scenario === "new goal" ? plan() : designPlan()),
      );
      return f.proposals.get(String(result.proposalId));
    };
    let last = await publish();
    expect(last?.plan.investigations).toEqual(
      scenario === "recommend" ? [prior] : [],
    );
    if (scenario === "recommend") {
      expect(f.cw.records.state(id).proposal).toBeNull();
      last = await publish();
      expect(last?.plan.investigations).toEqual([]);
    }
    expect(f.runs.size).toBe(1);
    await f.settle(turn);
    const settled = f.cw.records.state(id);
    if (scenario === "other branch") {
      expect(settled.proposal).toBeNull();
      expect(settled.designSubmission?.status).toBe("no-plan");
      expect(settled.design?.investigations).toEqual([prior]);
    } else expect(settled.proposal).toEqual(last);
    if (scenario === "new goal") {
      expect(settled.design).toBeUndefined();
      expect(settled.designSubmission).toBeUndefined();
      expect(settled.retainedDesign?.investigations).toEqual([prior]);
      const reply = f.send(id, "message", "按你推荐的来");
      await f.settle(reply);
      const discussed = f.cw.records.state(id);
      expect(discussed.proposal).toEqual(last);
      expect(discussed.designSubmission).toBeUndefined();
      expect(f.runs.size).toBe(1); // Only the original research, not an implementation.
      const binding = {
        conversationId: id,
        revision: discussed.revision,
        proposalId: last!.id,
        digest: last!.digest,
      };
      const grant = f.cw.approval(
        { ...binding, kind: "cadence-prepare", commandId: randomUUID() },
        caller,
      );
      if (grant.kind !== "cadence-grant") throw Error("missing grant");
      const commandId = randomUUID();
      f.cw.approval(
        { ...binding, kind: "cadence-approve", commandId, grant: grant.grant },
        caller,
      );
      expect(f.runs.get(commandId)?.phase).toBe("implementing");
      expect(f.cw.records.state(id).retainedDesign?.investigations).toEqual([
        prior,
      ]);
    }
  },
);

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
  await f.tool(turn, "cadence_plan", planWithoutIds());
  expect(f.cw.records.state(id).proposal?.plan.investigations).toEqual([]);
  await f.tool(turn, "cadence_research", question); // This one still belongs to turn.
  await f.tool(independent, "cadence_plan", planWithoutIds());
  expect(f.cw.records.state(other).proposal?.plan.investigations).toEqual([]);
  await f.settle(turn);
  const next = f.send(id, "message", "Another goal");
  await expect(f.tool(turn, "cadence_plan", planWithoutIds())).rejects.toThrow(
    "stale",
  );
  await f.tool(next, "cadence_plan", planWithoutIds());
  expect(f.cw.records.state(id).proposal?.plan.investigations).toEqual([]);
  await f.settle(next);
  await f.settle(independent);
});
