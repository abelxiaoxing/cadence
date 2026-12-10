import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ContractError, canonicalJson } from "../src/service/contracts/core.ts";
import { newDesign, reviseDesign } from "../src/service/contracts/design.ts";
import type { ModelSelector } from "../src/service/contracts/domain.ts";
import {
  type CadenceConversation,
  decodeWorkbenchCommand,
  decodeWorkbenchResult,
} from "../src/service/contracts/workbench.ts";
import { ConversationContexts } from "../src/service/conversation-contexts.ts";
import { CONTROL_SCHEMA } from "../src/service/conversation-controls.ts";
import { ConversationWorkflow } from "../src/service/conversation-workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { hash } from "../src/service/private-files.ts";
import { UnacceptedConversationCommand } from "../src/service/workbench-send-refusal.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { Workflows } from "../src/service/workflows.ts";
import { deliveryFixture } from "./helpers/delivery-fixture.ts";
import { designQuestionsFixture } from "./helpers/design-questions.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";
import { plan } from "./helpers/workflow-plan.ts";

// Real proposal/control/context persistence and admission checks. Stand-in model
// sources and settled-turn facts; no owner process, model request or worker.
function fixture({
  withDesign = false,
  withResearch = false,
  repo,
}: {
  withDesign?: boolean;
  withResearch?: boolean;
  repo?: ReturnType<typeof deliveryFixture>;
} = {}) {
  const dir = repo?.home ?? mkdtempSync(join(tmpdir(), "plan-revalidation-"));
  const cwd = repo?.root ?? join(dir, "project");
  if (!repo) mkdirSync(cwd, { mode: 0o700 });
  const coordination = new ServiceCoordination(cwd, join(dir, "state"));
  coordination.files.directory(coordination.directory, true);
  const location = { id: randomUUID(), cwd };
  const model: ModelSelector = {
    provider: "fixture",
    model: "fixed",
    api: "openai-completions",
    thinking: "off",
  };
  const turn = randomUUID();
  let leaf: string | null = "abcdef01";
  let settled = true;
  let runtime = fixtureRuntime();
  let secret: readonly string[] = [];
  const caller = {
    attachmentId: randomUUID(),
    authority: "browser" as const,
    accessGeneration: 1,
  };
  const gate = {
    acquire: vi.fn(() => {
      throw Error("must not execute");
    }),
  };
  const conversations = {
    records: {
      assertSupported() {},
      controlBound: () => true,
      hasCommand: (_id: string, id: string) => id === turn,
      latestRun: () => ({ commandId: turn, settled }),
      approvalHead: () => leaf,
      designLeafSeal: (_id: string, commandId: string, expected: string) =>
        settled && commandId === turn && leaf === expected
          ? "c".repeat(64)
          : undefined,
    },
    send: vi.fn(() => {
      throw Error("must not send");
    }),
  };
  const boot = () => {
    const epoch = randomUUID();
    let selected: (ModelSelector & { sourceSelectionId: string }) | null = null;
    const owner = {
      state: "idle",
      trackConversation: vi.fn(),
      lease: { assert() {}, registration: { epoch } },
      quarantine() {
        owner.state = "quarantined";
      },
    };
    const choice = {
      snapshot: () => ({
        selected: null,
        version: { epoch, accessGeneration: 1, configRev: 1, catalogId: epoch },
      }),
    };
    const models = {
      retainedSelection: (value: ModelSelector) =>
        selected && canonicalJson(value) === canonicalJson(model)
          ? selected
          : null,
      retainSelection: vi.fn((value: ModelSelector) => {
        if (canonicalJson(value) !== canonicalJson(model))
          throw new ContractError("unavailable");
        selected ??= { ...model, sourceSelectionId: randomUUID() };
        return selected;
      }),
      assertCurrent() {},
      catalog: () => ({
        entries: [
          {
            provider: model.provider,
            model: model.model,
            api: model.api,
            reasoning: true,
            thinking: [{ level: model.thinking, selectable: true }],
          },
        ],
        degraded: [],
      }),
      workerSettings: () => structuredClone(runtime),
    };
    const options = {
      coordination,
      owner,
      choice,
      models,
      cwd,
      gate,
      secrets: () => secret,
    };
    const contexts = new ConversationContexts(
      options as unknown as ConstructorParameters<
        typeof ConversationContexts
      >[0],
    );
    const workflows = new Workflows({
      ...options,
      contexts,
    } as unknown as ConstructorParameters<typeof Workflows>[0]);
    const control = new ConversationWorkflow({
      ...options,
      contexts,
      workflows,
      conversations,
    } as unknown as ConstructorParameters<typeof ConversationWorkflow>[0]);
    return { epoch, owner, contexts, workflows, control, models };
  };
  const first = boot();
  const choice = first.contexts.choose(
    location,
    first.contexts.snapshot(location).version,
    model,
    false,
  );
  // Retained observation fixtures, in the same store the real publisher and
  // Stage 2 reader use. No worker is launched to construct these snapshots.
  const record = (answer: string) => {
    const run = randomUUID(),
      id = randomUUID(),
      step = `research-1-${id}`;
    const { store } = first.workflows;
    store.write(store.path(run, `results/${hash(step)}.json`), {
      result: { text: answer },
    });
    store.write(join(store.root, "investigations", `${id}.json`), {
      run,
      step,
      question: "q",
      commit: null,
      at: Date.now(),
      files: [],
    });
    return { run, id };
  };
  const linked = withResearch ? record("Original answer") : undefined;
  const proposed = first.workflows.command(randomUUID(), first.epoch, {
    action: "propose",
    model: choice.version,
    plan: {
      ...plan(),
      ...(withDesign
        ? {
            outcomes: [
              {
                result: "Update glass and motion",
                conditions: [],
                choices: [
                  "Where should glass appear? — Frames",
                  "Which motion? — Quiet",
                ],
              },
            ],
          }
        : {}),
      delivery: repo ? "local-merge" : "working-copy",
      investigations: linked ? [linked.id] : [],
    },
  });
  if (proposed.kind !== "workflow" || proposed.response.type !== "proposal")
    throw Error("fixture");
  const original = proposed.response.proposal;
  const later = withResearch ? record("Later answer") : undefined;
  const state: CadenceConversation = {
    id: location.id,
    revision: 2,
    enabled: true,
    head: turn,
    proposal: original,
    runs: linked && later ? [linked.run, later.run] : [],
  };
  if (withDesign) {
    const design = reviseDesign(
      newDesign(randomUUID(), { questions: designQuestionsFixture }),
      [],
      true,
    );
    state.design = design;
    state.designSubmission = {
      status: "ready",
      conversationId: state.id,
      commandId: turn,
      designId: design.id,
      designRevision: design.revision,
      leaf,
      source: randomUUID(),
      fileSeal: "c".repeat(64),
      sourceProposalId: original.id,
      proposalId: original.id,
      digest: original.digest,
    };
  }
  coordination.files.create(
    first.control.records.path(location.id),
    canonicalJson({ schema: CONTROL_SCHEMA, state }),
  );
  const request = (live: ReturnType<typeof boot>) =>
    decodeWorkbenchCommand({
      kind: "cadence-revalidate",
      commandId: randomUUID(),
      conversationId: location.id,
      revision: state.revision,
      proposalId: original.id,
      digest: original.digest,
      head: leaf,
      context: live.contexts.records.read(location).context,
      expected: live.contexts.snapshot(location).version,
      model,
    }) as Extract<
      ReturnType<typeof decodeWorkbenchCommand>,
      { kind: "cadence-revalidate" }
    >;
  return {
    ...first,
    first,
    boot,
    original,
    linked,
    later,
    state,
    location,
    model,
    caller,
    request,
    coordination,
    gate,
    conversations,
    moveLeaf: () => {
      leaf = "abcdef02";
    },
    unsettled: () => {
      settled = false;
    },
    runtime: () => {
      runtime = fixtureRuntime({ retry: { maxRetries: 40 } });
    },
    resetRuntime: () => {
      runtime = fixtureRuntime();
    },
    redact: (value: string) => {
      secret = [value];
    },
  };
}

it("never publishes a silently redacted selected result or confirmed custom answer", () => {
  const f = fixture({ withDesign: true });
  const cmd = randomUUID();
  expect(() =>
    f.workflows.command(cmd, f.epoch, {
      action: "propose",
      model: f.original.model,
      plan: {
        ...f.original.plan,
        outcomes: [
          {
            result: "Keep badge",
            conditions: [],
            choices: ["Label — Flag bearer\tbadge"],
          },
        ],
      },
    }),
  ).toThrow("forbidden");
  expect(() => f.workflows.proposal(cmd)).toThrow();
  expect(f.control.records.state(f.location.id).proposal).toEqual(f.original);
});

it("revalidating a certified design changes only its execution binding and does not transfer approval", () => {
  const f = fixture({ withDesign: true }),
    restarted = f.boot();
  const confirmed = restarted.control.revalidate(
    f.request(restarted),
    f.caller,
  );
  if (confirmed.kind !== "cadence-revalidated" || !confirmed.state.proposal)
    throw Error("reply");
  const next = confirmed.state.proposal;
  expect(next.id).not.toBe(f.original.id);
  expect(confirmed.state.designSubmission).toEqual({
    ...f.state.designSubmission,
    proposalId: next.id,
  });
  expect(next.plan).toEqual(f.original.plan);
  expect(restarted.control.records.state(f.state.id)).toEqual(confirmed.state);
  const prepare = {
    kind: "cadence-prepare" as const,
    commandId: randomUUID(),
    conversationId: f.state.id,
    revision: confirmed.state.revision,
    proposalId: next.id,
    digest: next.digest,
  };
  expect(() =>
    restarted.control.approval(
      { ...prepare, kind: "cadence-approve", grant: randomUUID() },
      f.caller,
    ),
  ).toThrow("expired-grant");
  expect(restarted.control.approval(prepare, f.caller)).toMatchObject({
    kind: "cadence-grant",
    proposal: next,
  });
  f.moveLeaf();
  const changed = {
    ...f.request(restarted),
    revision: prepare.revision,
    proposalId: next.id,
  };
  expect(() => restarted.control.revalidate(changed, f.caller)).toThrow(
    "stale",
  );
  expect(f.gate.acquire).not.toHaveBeenCalled();
  expect(f.conversations.send).not.toHaveBeenCalled();
});

it("revalidates the same design on a new local target and admits only a fresh confirmation for that placement", async () => {
  const repo = deliveryFixture();
  repo.git("config", "user.name", "Design fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  const f = fixture({ withDesign: true, repo });
  const execute = vi
    .spyOn(f.workflows, "execute")
    .mockResolvedValue({ status: "settled" });
  const prepare = {
    kind: "cadence-prepare" as const,
    commandId: randomUUID(),
    conversationId: f.state.id,
    revision: f.state.revision,
    proposalId: f.original.id,
    digest: f.original.digest,
  };
  const grantA = f.control.approval(prepare, f.caller);
  if (grantA.kind !== "cadence-grant") throw Error("grant");
  const old = {
    ...prepare,
    kind: "cadence-approve" as const,
    commandId: randomUUID(),
    grant: grantA.grant,
  };
  expect(f.original.delivery?.target.branch).toBe("refs/heads/main");
  repo.git("switch", "-c", "new-target");
  expect(() => f.control.approval(old, f.caller)).toThrow("stale");
  const refused = f.control.records.state(f.state.id);
  expect(refused.designSubmission).toMatchObject({ grantExpiresAt: 0 });
  const revalidated = f.control.revalidate(
    { ...f.request(f.first), revision: refused.revision },
    f.caller,
  );
  if (revalidated.kind !== "cadence-revalidated" || !revalidated.state.proposal)
    throw Error("reply");
  const { proposal, revision, designSubmission } = revalidated.state;
  expect(proposal.id).not.toBe(f.original.id);
  expect(proposal.digest).not.toBe(f.original.digest);
  expect(proposal.plan).toEqual(f.original.plan);
  expect(proposal.delivery?.target.branch).toBe("refs/heads/new-target");
  expect(designSubmission).toEqual({
    ...f.state.designSubmission,
    proposalId: proposal.id,
    digest: proposal.digest,
  });
  const current = {
    ...prepare,
    revision,
    proposalId: proposal.id,
    digest: proposal.digest,
  };
  expect(() => f.control.approval(old, f.caller)).toThrow("stale");
  expect(() =>
    f.control.approval(
      { ...old, ...current, kind: "cadence-approve" },
      f.caller,
    ),
  ).toThrow("expired-grant");
  const grantB = f.control.approval(
    { ...current, commandId: randomUUID() },
    f.caller,
  );
  if (grantB.kind !== "cadence-grant") throw Error("grant");
  expect(grantB.proposal).toEqual(proposal);
  expect(f.workflows.activeRuns().runs).toEqual([]);
  expect(f.owner.trackConversation).not.toHaveBeenCalled();
  const confirm = {
    ...current,
    kind: "cadence-approve" as const,
    commandId: randomUUID(),
    grant: grantB.grant,
  };
  const result = f.control.approval(confirm, f.caller);
  expect(result).toMatchObject({
    kind: "workflow",
    response: { type: "run", run: { id: confirm.commandId } },
  });
  expect(f.control.approval(confirm, f.caller)).toEqual(result);
  await f.workflows.join(confirm.commandId);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(f.gate.acquire).not.toHaveBeenCalled();
});

function prepareOtherWorkflow(f: ReturnType<typeof fixture>) {
  const location = { ...f.location, id: randomUUID() };
  const choice = f.contexts.choose(
    location,
    f.contexts.snapshot(location).version,
    f.model,
    false,
  );
  const proposed = f.workflows.command(
    randomUUID(),
    f.epoch,
    {
      action: "propose",
      model: choice.version,
      plan: f.original.plan,
    },
    { definite: true },
  );
  if (proposed.kind !== "workflow" || proposed.response.type !== "proposal")
    throw Error("proposal");
  const { id: proposalId, digest } = proposed.response.proposal;
  const prepared = f.workflows.command(
    randomUUID(),
    f.epoch,
    {
      action: "prepare",
      proposalId,
      digest,
    },
    { definite: true },
  );
  if (prepared.kind !== "workflow" || prepared.response.type !== "grant")
    throw Error("grant");
  return {
    proposalId,
    digest,
    grant: prepared.response.grant,
    expiresAt: prepared.response.expiresAt,
  };
}

async function checkDesignExpiry(
  firstObservation: "approve" | "read" | "executor" | "executor-at-deadline",
) {
  const f = fixture({ withDesign: true });
  const execute = vi
    .spyOn(f.workflows, "execute")
    .mockResolvedValue({ status: "settled" });
  const prepare = {
    kind: "cadence-prepare" as const,
    commandId: randomUUID(),
    conversationId: f.state.id,
    revision: f.state.revision,
    proposalId: f.original.id,
    digest: f.original.digest,
  };
  const first = f.control.approval(prepare, f.caller);
  if (first.kind !== "cadence-grant") throw Error("grant");
  expect(f.control.records.state(f.state.id).designSubmission).toEqual({
    ...f.state.designSubmission,
    grantExpiresAt: first.expiresAt,
  });
  const clock = vi.spyOn(Date, "now").mockReturnValue(first.expiresAt - 1);
  try {
    const second = f.control.approval(
      { ...prepare, commandId: randomUUID() },
      f.caller,
    );
    expect(second).toMatchObject({
      kind: "cadence-grant",
      expiresAt: first.expiresAt,
    });
    if (second.kind !== "cadence-grant") throw Error("grant");
    clock.mockReturnValue(
      first.expiresAt + Number(firstObservation === "executor"),
    );
    let other: ReturnType<typeof prepareOtherWorkflow> | undefined;
    if (
      firstObservation === "executor" ||
      firstObservation === "executor-at-deadline"
    ) {
      // Only B's native prepare sees expiry. Keep both A wrappers attached
      // and roll back before reading A or trying either confirmation.
      other = prepareOtherWorkflow(f);
      expect(other.expiresAt).toBe(Date.now() + 120000);
      clock.mockReturnValue(first.expiresAt - 1);
    }
    const approve = {
      ...prepare,
      kind: "cadence-approve" as const,
      commandId: randomUUID(),
      grant: first.grant,
    };
    if (firstObservation === "approve")
      expect(() => f.control.approval(approve, f.caller)).toThrow(
        "expired-grant",
      );
    expect(f.control.records.state(f.state.id).designSubmission).toMatchObject({
      proposalId: f.original.id,
      grantExpiresAt: 0,
    });
    clock.mockReturnValue(first.expiresAt - 1);
    // In the read-first case neither attachment nor any command has revoked
    // this grant. Another read and the delayed click see the same expiry.
    expect(f.control.records.state(f.state.id).designSubmission).toMatchObject({
      grantExpiresAt: 0,
    });
    expect(() => f.control.approval(approve, f.caller)).toThrow(
      "expired-grant",
    );
    expect(() =>
      f.control.approval({ ...prepare, commandId: randomUUID() }, f.caller),
    ).toThrow("expired-grant");
    const delayed = {
      ...approve,
      commandId: randomUUID(),
      grant: second.grant,
    };
    expect(() => f.control.approval(delayed, f.caller)).toThrow(
      UnacceptedConversationCommand,
    );
    for (const { commandId } of [approve, delayed]) {
      expect(
        existsSync(
          join(
            f.control.records.root,
            f.state.id,
            "approvals",
            `${commandId}.json`,
          ),
        ),
      ).toBe(false);
      expect(
        existsSync(f.workflows.store.path(commandId, "accepted.json")),
      ).toBe(false);
    }
    expect(f.owner.trackConversation).not.toHaveBeenCalled();
    const refused = f.control.records.state(f.state.id);
    expect(refused.designSubmission).toMatchObject({ grantExpiresAt: 0 });
    const rebound = f.control.revalidate(
      { ...f.request(f.first), revision: refused.revision },
      f.caller,
    );
    if (rebound.kind !== "cadence-revalidated" || !rebound.state.proposal)
      throw Error("fixture");
    expect(rebound.state.designSubmission).not.toHaveProperty("grantExpiresAt");
    expect(f.owner.trackConversation).not.toHaveBeenCalled();
    const next = {
      ...prepare,
      commandId: randomUUID(),
      revision: rebound.state.revision,
      proposalId: rebound.state.proposal.id,
      digest: rebound.state.proposal.digest,
    };
    expect(() => f.control.approval(approve, f.caller)).toThrow("stale");
    const fresh = f.control.approval(next, f.caller);
    if (fresh.kind !== "cadence-grant") throw Error("grant");
    expect(fresh.expiresAt).toBeGreaterThan(first.expiresAt);
    expect(execute).not.toHaveBeenCalled();
    const confirm = {
      ...next,
      commandId: randomUUID(),
      kind: "cadence-approve" as const,
      grant: fresh.grant,
    };
    const admitted = f.control.approval(confirm, f.caller);
    expect(f.control.approval(confirm, f.caller)).toEqual(admitted);
    await f.workflows.join(confirm.commandId);
    expect(execute).toHaveBeenCalledTimes(1);
    if (other) {
      // Independent native consent remains valid even at its inclusive limit.
      clock.mockReturnValue(other.expiresAt);
      const id = randomUUID();
      f.workflows.command(
        id,
        f.epoch,
        {
          action: "execute",
          proposalId: other.proposalId,
          digest: other.digest,
          grant: other.grant,
        },
        { definite: true },
      );
      await f.workflows.join(id);
      expect(execute).toHaveBeenCalledTimes(2);
    }
  } finally {
    clock.mockRestore();
  }
}

it("the owner bounds fresh design grants by the first grant's expiry until explicit revalidation", () =>
  checkDesignExpiry("approve"));

it("observing an expired design grant prevents its revival after a clock rollback without any intervening command", () =>
  checkDesignExpiry("read"));

it.each(["executor", "executor-at-deadline"] as const)(
  "an independent native prepare permanently expires both paired design grants (%s)",
  checkDesignExpiry,
);

it("a repeat prepare cannot use its newly issued token as proof of a still-live binding", () => {
  const f = fixture({ withDesign: true });
  const prepare = {
    kind: "cadence-prepare" as const,
    conversationId: f.state.id,
    revision: f.state.revision,
    proposalId: f.original.id,
    digest: f.original.digest,
  };
  f.control.approval({ ...prepare, commandId: randomUUID() }, f.caller);
  const command = f.workflows.command.bind(f.workflows);
  const issued = vi
    .spyOn(f.workflows, "command")
    .mockImplementationOnce((...args) => {
      const result = command(...args);
      f.control.detach(f.caller.attachmentId);
      return result;
    });
  expect(() =>
    f.control.approval(
      { ...prepare, commandId: randomUUID() },
      { ...f.caller, attachmentId: randomUUID() },
    ),
  ).toThrow("expired-grant");
  const discarded = issued.mock.results[0].value;
  if (discarded.kind !== "workflow" || discarded.response.type !== "grant")
    throw Error("grant");
  const { grant } = discarded.response;
  expect(() =>
    command(randomUUID(), f.epoch, {
      action: "execute",
      proposalId: prepare.proposalId,
      digest: prepare.digest,
      grant,
    }),
  ).toThrow("expired-grant");
  expect(f.control.records.state(f.state.id).designSubmission).toMatchObject({
    grantExpiresAt: 0,
  });
  expect(f.owner.trackConversation).not.toHaveBeenCalled();
});

it("does not admit a design when the first deadline is reached during executor checks", () => {
  const f = fixture({ withDesign: true });
  const execute = vi
    .spyOn(f.workflows, "execute")
    .mockResolvedValue({ status: "settled" });
  const prepare = {
    kind: "cadence-prepare" as const,
    commandId: randomUUID(),
    conversationId: f.state.id,
    revision: f.state.revision,
    proposalId: f.original.id,
    digest: f.original.digest,
  };
  const first = f.control.approval(prepare, f.caller);
  if (first.kind !== "cadence-grant") throw Error("grant");
  const clock = vi.spyOn(Date, "now").mockReturnValue(first.expiresAt - 1);
  try {
    // The second token and its wrapper share the first deadline.
    const second = f.control.approval(
      { ...prepare, commandId: randomUUID() },
      f.caller,
    );
    if (second.kind !== "cadence-grant") throw Error("grant");
    const command = f.workflows.command.bind(f.workflows);
    vi.spyOn(f.workflows, "command").mockImplementation(
      (id, epoch, request, options) =>
        command(id, epoch, request, {
          ...options,
          beforeAdmission: () => {
            clock.mockReturnValue(first.expiresAt);
            options?.beforeAdmission?.();
          },
        }),
    );
    expect(() =>
      f.control.approval(
        {
          ...prepare,
          commandId: randomUUID(),
          kind: "cadence-approve",
          grant: second.grant,
        },
        f.caller,
      ),
    ).toThrow("expired-grant");
    clock.mockReturnValue(first.expiresAt - 1);
    expect(f.control.records.state(f.state.id).designSubmission).toMatchObject({
      grantExpiresAt: 0,
    });
    expect(f.workflows.activeRuns().runs).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(f.gate.acquire).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it("does not bind a revalidation chain to a different design publication with identical bytes", () => {
  const f = fixture({ withDesign: true });
  const unrelated = f.workflows.command(randomUUID(), f.epoch, {
    action: "propose",
    model: f.original.model,
    plan: f.original.plan,
  });
  if (unrelated.kind !== "workflow" || unrelated.response.type !== "proposal")
    throw Error("fixture");
  expect(unrelated.response.proposal.digest).toBe(f.original.digest);
  const reply = f.control.revalidate(f.request(f.first), f.caller);
  if (
    reply.kind !== "cadence-revalidated" ||
    reply.state.designSubmission?.status !== "ready" ||
    !reply.state.proposal
  )
    throw Error("fixture");
  reply.state.designSubmission.sourceProposalId =
    unrelated.response.proposal.id;
  writeFileSync(
    f.control.records.path(f.state.id),
    canonicalJson({ schema: CONTROL_SCHEMA, state: reply.state }),
  );
  expect(() =>
    f.control.approval(
      {
        kind: "cadence-prepare",
        commandId: randomUUID(),
        conversationId: f.state.id,
        revision: reply.state.revision,
        proposalId: reply.state.proposal!.id,
        digest: reply.state.proposal!.digest,
      },
      f.caller,
    ),
  ).toThrow("stale");
});

it("a retained design with no evidence is readable but revalidation cannot certify it", () => {
  const f = fixture({ withDesign: true });
  const { designSubmission: old, ...state } = f.state;
  if (old?.status !== "ready") throw Error("fixture");
  const { source: _missingFile, ...leafOnly } = old;
  writeFileSync(
    f.control.records.path(state.id),
    canonicalJson({
      schema: CONTROL_SCHEMA,
      state: { ...state, designSubmission: leafOnly },
    }),
  );
  expect(f.control.records.state(state.id)).toMatchObject({
    proposal: null,
    retiredProposal: f.original,
  });
  expect(() => f.control.revalidate(f.request(f.first), f.caller)).toThrow(
    "stale",
  );
  writeFileSync(
    f.control.records.path(f.state.id),
    canonicalJson({ schema: CONTROL_SCHEMA, state }),
  );
  expect(f.control.records.state(f.state.id)).toEqual(state);
  expect(() => f.control.revalidate(f.request(f.first), f.caller)).toThrow(
    "stale",
  );
  f.control.editDesign(
    {
      kind: "cadence-design-edit",
      commandId: randomUUID(),
      conversationId: state.id,
      revision: state.revision,
      designId: state.design!.id,
      answers: [],
    },
    f.caller,
  );
  const restarted = f.boot();
  const edited = restarted.control.records.state(state.id);
  expect(edited.proposal).toBeNull();
  expect(edited.retiredProposal).toEqual(f.original);
  expect(() =>
    restarted.control.revalidate(
      { ...f.request(restarted), revision: edited.revision },
      f.caller,
    ),
  ).toThrow("stale");
  expect(f.gate.acquire).not.toHaveBeenCalled();
});

it("a restarted owner revalidates immutable plan content without Send, a grant or execution; only fresh confirmation prepares a grant", () => {
  const f = fixture();
  const originalPath = join(
    f.coordination.directory,
    "workflows-v1",
    "proposals",
    `${f.original.id}.json`,
  );
  const originalBytes = readFileSync(originalPath);
  const previous = f.control.approval(
    {
      kind: "cadence-prepare",
      commandId: randomUUID(),
      conversationId: f.location.id,
      revision: f.state.revision,
      proposalId: f.original.id,
      digest: f.original.digest,
    },
    f.caller,
  );
  expect(previous.kind).toBe("cadence-grant");
  const restarted = f.boot();
  expect(restarted.contexts.snapshot(f.location).selected).toBeNull();
  expect(() =>
    restarted.control.approval(
      {
        kind: "cadence-prepare",
        commandId: randomUUID(),
        conversationId: f.location.id,
        revision: f.state.revision,
        proposalId: f.original.id,
        digest: f.original.digest,
      },
      f.caller,
    ),
  ).toThrow("stale");
  const command = f.request(restarted);
  const result = decodeWorkbenchResult(
    restarted.control.revalidate(command, f.caller),
  );
  if (result.kind !== "cadence-revalidated" || !result.state.proposal)
    throw Error("result");
  const fresh = result.state.proposal;
  expect(result.state).toMatchObject({
    revision: 3,
    head: f.state.head,
    runs: [],
  });
  expect(fresh).toMatchObject({
    id: command.commandId,
    epoch: restarted.epoch,
    revalidatedFrom: f.original.id,
    plan: f.original.plan,
    digest: f.original.digest,
  });
  expect(fresh.model).not.toEqual(f.original.model);
  expect(readFileSync(originalPath)).toEqual(originalBytes);
  expect(restarted.control.records.state(f.location.id)).toEqual(result.state);
  expect(restarted.models.retainSelection).toHaveBeenCalledTimes(1);
  expect(f.gate.acquire).not.toHaveBeenCalled();
  expect(f.conversations.send).not.toHaveBeenCalled();
  expect(restarted.workflows.activeRuns().runs).toEqual([]);
  expect(
    existsSync(join(f.coordination.directory, "workflows-v1", "runs")),
  ).toBe(false);
  // An old tab and a repeated validation cannot overwrite this new decision.
  expect(() => restarted.control.revalidate(command, f.caller)).toThrow(
    "stale",
  );
  expect(() =>
    restarted.control.revalidate(
      { ...command, commandId: randomUUID() },
      f.caller,
    ),
  ).toThrow("stale");
  expect(restarted.models.retainSelection).toHaveBeenCalledTimes(1);
  expect(() =>
    restarted.control.approval(
      {
        kind: "cadence-approve",
        commandId: randomUUID(),
        conversationId: f.location.id,
        revision: f.state.revision,
        proposalId: f.original.id,
        digest: f.original.digest,
        grant: previous.kind === "cadence-grant" ? previous.grant : "",
      },
      f.caller,
    ),
  ).toThrow("stale");
  const prepared = restarted.control.approval(
    {
      kind: "cadence-prepare",
      commandId: randomUUID(),
      conversationId: f.location.id,
      revision: result.state.revision,
      proposalId: fresh.id,
      digest: fresh.digest,
    },
    f.caller,
  );
  expect(prepared).toMatchObject({ kind: "cadence-grant", proposal: fresh });
  expect(f.gate.acquire).not.toHaveBeenCalled();
});

it.each([
  "head",
  "revision",
  "proposal",
  "digest",
  "context",
  "epoch",
  "caller",
  "unknown",
  "stopping",
])(
  "changed %s refuses before model restoration or proposal publication",
  (changed) => {
    const f = fixture();
    const live = f.boot();
    const command = f.request(live);
    if (changed === "head") f.moveLeaf();
    if (changed === "revision") command.revision++;
    if (changed === "proposal") command.proposalId = randomUUID();
    if (changed === "digest") command.digest = "a".repeat(64);
    if (changed === "context") command.context.revision++;
    if (changed === "epoch") command.expected.epoch = randomUUID();
    if (changed === "unknown") f.unsettled();
    if (changed === "stopping") live.owner.state = "stopping";
    const call = () =>
      live.control.revalidate(
        command,
        changed === "caller" ? undefined : f.caller,
      );
    expect(call).toThrow(
      changed === "caller"
        ? "forbidden"
        : changed === "stopping"
          ? "quarantine"
          : "stale",
    );
    if (changed !== "stopping")
      expect(call).toThrow(UnacceptedConversationCommand);
    expect(live.models.retainSelection).not.toHaveBeenCalled();
    expect(live.control.records.state(f.location.id)).toEqual(f.state);
    expect(f.gate.acquire).not.toHaveBeenCalled();
  },
);

it("re-observes settings and working-copy evidence but keeps the same investigations and plan digest", async () => {
  const f = fixture({ withResearch: true });
  f.runtime();
  writeFileSync(join(f.location.cwd, "changed.txt"), "outside change");
  const live = f.boot();
  const result = live.control.revalidate(f.request(live), f.caller);
  if (result.kind !== "cadence-revalidated") throw Error("result");
  const fresh = result.state.proposal!;
  expect(live.workflows.investigated(f.later!.id)).toBe(true);
  expect(fresh.plan.investigations).toEqual([f.linked!.id]);
  expect(fresh.plan).toEqual(f.original.plan);
  const reading = await live.workflows.research.reader(
    { proposal: fresh, run: {}, knowledge: {} } as Live,
    f.location.cwd,
    "plan-route",
    "planning",
  );
  expect(reading.named.extra).toEqual([
    expect.objectContaining({
      label: `investigation ${f.linked!.id}`,
      body: expect.stringContaining("Original answer"),
    }),
  ]);
  expect(result.state.proposal?.digest).toEqual(f.original.digest);
  expect(result.state.proposal?.observation).not.toBe(f.original.observation);
  expect(result.state.proposal?.display?.runtime).not.toBe(
    f.original.display?.runtime,
  );
  expect(f.gate.acquire).not.toHaveBeenCalled();
});

it("an executor refusal after browser confirmation is genuinely effect-free, retaining both grants and no phantom approval evidence", () => {
  const f = fixture();
  const base = {
    conversationId: f.location.id,
    revision: f.state.revision,
    proposalId: f.original.id,
    digest: f.original.digest,
  };
  const command = vi.spyOn(f.workflows, "command");
  const prepared = f.control.approval(
    { kind: "cadence-prepare", commandId: randomUUID(), ...base },
    f.caller,
  );
  if (prepared.kind !== "cadence-grant") throw Error("grant");
  const native = command.mock.results[0].value;
  if (native.kind !== "workflow" || native.response.type !== "grant")
    throw Error("native grant");
  f.runtime();
  const id = randomUUID();
  const submit = () =>
    f.control.approval(
      {
        kind: "cadence-approve",
        commandId: id,
        grant: prepared.grant,
        ...base,
      },
      f.caller,
    );
  expect(submit).toThrow(UnacceptedConversationCommand);
  expect(submit).toThrow("stale");
  expect(f.control.records.state(f.location.id)).toEqual(f.state);
  expect(
    existsSync(
      join(f.control.records.root, f.location.id, "approvals", `${id}.json`),
    ),
  ).toBe(false);
  expect(f.workflows.activeRuns().runs).toEqual([]);
  f.resetRuntime();
  // Reach the admission boundary with the same grants. A stand-in recorder
  // failure stops before work, proving neither grant was consumed by refusal.
  const original = Workflows.prototype.command.bind(f.workflows);
  command.mockImplementation((id, epoch, request) =>
    original(id, epoch, request, {
      beforeAdmission: () => {
        throw Error("admission reached");
      },
    }),
  );
  expect(submit).toThrow("admission reached");
  expect(f.gate.acquire).not.toHaveBeenCalled();
});

it("revalidation retires the underlying executor grant, not just its browser wrapper", () => {
  const f = fixture();
  const command = vi.spyOn(f.workflows, "command");
  f.control.approval(
    {
      kind: "cadence-prepare",
      commandId: randomUUID(),
      conversationId: f.location.id,
      revision: f.state.revision,
      proposalId: f.original.id,
      digest: f.original.digest,
    },
    f.caller,
  );
  const native = command.mock.results[0].value;
  if (native.kind !== "workflow" || native.response.type !== "grant")
    throw Error("native grant");
  f.control.revalidate(f.request(f.first), f.caller);
  expect(() =>
    f.workflows.command(randomUUID(), f.epoch, {
      action: "execute",
      proposalId: f.original.id,
      digest: f.original.digest,
      grant: native.response.grant,
    }),
  ).toThrow("expired-grant");
  expect(f.gate.acquire).not.toHaveBeenCalled();
});

it("unavailable selected model never substitutes a default, and a newly sensitive agreement is not silently rewritten", () => {
  const f = fixture();
  const live = f.boot();
  const command = f.request(live);
  command.model.model = "missing";
  const unavailableCall = () => live.control.revalidate(command, f.caller);
  expect(unavailableCall).toThrow("unavailable");
  expect(unavailableCall).toThrow(UnacceptedConversationCommand);
  expect(live.control.records.state(f.location.id)).toEqual(f.state);
  f.redact(f.original.plan.goal);
  expect(() => live.control.revalidate(f.request(live), f.caller)).toThrow(
    "forbidden",
  );
  expect(live.control.records.state(f.location.id)).toEqual(f.state);
});

it("ConversationContexts.catalog() reads the conversation context record only once per request", () => {
  const f = fixture();
  const readSpy = vi.spyOn(f.contexts.records, "read");
  const catalog = f.contexts.catalog(f.location);
  expect(catalog.entries.length).toBeGreaterThan(0);
  expect(readSpy).toHaveBeenCalledTimes(1);
});
