import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import {
  buildCoordinatorContext,
  readableProposal,
} from "../src/coordinator-context.ts";
import {
  browserStatusToolInput,
  nativeStatusToolInput,
  stepToolInput,
} from "../src/coordinator-status.ts";
import {
  deliverParameters,
  PLAN_PARAMETERS,
  preparePlanArguments,
} from "../src/coordinator-tools.ts";
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import {
  decodeWorkflowPlan,
  decodeWorkflowProposal,
  decodeWorkflowRequest,
  type ProposalInput,
  readableWorkflowPlan,
  type WorkflowRun,
  workflowPlanInput,
  workflowProposalInput,
} from "../src/service/contracts/workflow.ts";
import { deriveDeliveryRunId } from "../src/service/private-files.ts";
import { RepositoryCoordination } from "../src/service/repository-coordination.ts";
import {
  proposalDigest,
  recordBaseline,
  runnerInputs,
} from "../src/service/workflow-acceptance.ts";
import {
  deliveryObservation,
  WorkflowDelivery,
} from "../src/service/workflow-delivery.ts";
import {
  retainedDelta,
  retainedDeltaAsync,
} from "../src/service/workflow-git.ts";
import { observeContinuationSeed } from "../src/service/workflow-seed.ts";
import { restoreContinuation } from "../src/service/workflows/continuation.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { Workflows } from "../src/service/workflows.ts";
import { deliveryFixture } from "./helpers/delivery-fixture.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";
import { plan } from "./helpers/workflow-plan.ts";

afterEach(() => vi.restoreAllMocks());

it("validates continueFrom contract constraints and projects continuable runs to the coordinator", () => {
  const sourceId = randomUUID();
  const parsed = workflowPlanInput({
    ...plan(),
    continueFrom: sourceId,
  });
  expect(parsed.continueFrom).toBe(sourceId);
  expect(readableWorkflowPlan(parsed)).toContain(sourceId);
  expect(
    workflowPlanInput({ ...plan(), continueFrom: null }).continueFrom,
  ).toBeUndefined();
  expect(
    workflowPlanInput({ ...plan(), continueFrom: "" }).continueFrom,
  ).toBeUndefined();
  expect(
    preparePlanArguments({ ...plan(), continueFrom: sourceId }).continueFrom,
  ).toBe(sourceId);
  expect(() => preparePlanArguments({ ...plan(), continueFrom: 123 })).toThrow(
    "continueFrom",
  );
  expect(() =>
    decodeWorkflowPlan({ ...plan(), continueFrom: "not-a-uuid" }),
  ).toThrow("continueFrom");
  expect(() =>
    decodeWorkflowPlan({
      ...plan(),
      delivery: "working-copy",
      continueFrom: sourceId,
    }),
  ).toThrow("local-merge");
  expect(() =>
    decodeWorkflowPlan({
      ...plan(),
      parallel: true,
      continueFrom: sourceId,
    }),
  ).toThrow("parallel");

  const runBase = (status: WorkflowRun["status"]): WorkflowRun =>
    ({
      id: randomUUID(),
      epoch: randomUUID(),
      goal: "Spawn readiness",
      status,
      phase: "finished",
      steps: [],
      notice: "",
      mergedCommit: status === "completed" ? "a".repeat(40) : null,
      humanReviewed: false,
      delivery: {
        binding: {
          target: {
            checkoutRoot: "/repo",
            repository: "/repo/.git",
            repositoryIdentity: "b".repeat(64),
            branch: "refs/heads/main",
            head: "c".repeat(40),
          },
        },
        taskBranch: `refs/heads/cadence/task-${sourceId}`,
        worktreeRoot: "/state/worktree/integration",
        preparation: "ready",
        workspace: {
          head: "c".repeat(40),
          state: "retained",
          mode: "detached",
        },
        candidate: null,
        acceptance: null,
        integration: {
          status: status === "completed" ? "applied" : "pending",
          before: "c".repeat(40),
          after: status === "completed" ? "a".repeat(40) : null,
          reason: "",
        },
        cleanup: { status: "retained", reason: "" },
      },
    }) as WorkflowRun;

  const failedRun = runBase("failed");
  const completedRun = runBase("completed");
  const unknownRun = runBase("unknown");
  const context = buildCoordinatorContext({
    runs: [failedRun.id, completedRun.id, unknownRun.id],
    recent: [failedRun, completedRun, unknownRun],
    proposal: null,
  });
  expect(context).toContain(`"id":"${failedRun.id}"`);
  expect(context).toContain('"continuable":true');
  expect(context.match(/"continuable":true/gu)).toHaveLength(1);
});

it("restores retained test obligations and worktree deltas while rejecting unsafe or mutated sources", async () => {
  const f = deliveryFixture();
  f.git("config", "user.name", "Fixture");
  f.git("config", "user.email", "fixture@example.invalid");
  const lease = f.c.acquire({
    schema: "cadence-service-owner-config/1",
    endpoint: "http://127.0.0.1:31417",
    policyIdentity: "a".repeat(64),
  });
  const epoch = lease.registration.epoch;
  const version = {
    epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
  };
  const owner = {
    lease,
    state: "idle",
    quarantine() {},
    trackConversation() {},
  };
  const workflows = new Workflows({
    cwd: f.root,
    coordination: f.c,
    gate: new CheckoutGate(owner as never),
    owner,
    contexts: {
      capture: () => ({
        cwd: f.root,
        checkoutRoot: f.root,
        version,
        model: {
          sourceSelectionId: randomUUID(),
          provider: "fixture",
          model: "fixture",
          api: "openai-completions",
          thinking: "off",
        },
      }),
    },
    models: {
      workerSettings: () => fixtureRuntime(),
      assertCurrent() {},
    },
    choice: { snapshot: () => ({ version }) },
    secrets: () => [],
  } as unknown as ConstructorParameters<typeof Workflows>[0]);
  vi.spyOn(workflows, "execute").mockResolvedValue(undefined as never);
  try {
    const imageModel = {
      provider: "codex",
      model: "art",
      api: "openai-images",
    };
    const makeProposal = (input: ProposalInput, sendId?: string) => {
      const id = sendId ? deriveDeliveryRunId(sendId) : randomUUID();
      const result = workflows.command(id, epoch, {
        action: "deliver",
        plan: input,
        model: version,
        ...(sendId ? { imageGrant: { sendId, imageModel } } : {}),
      });
      if (result.kind !== "workflow" || result.response.type !== "run")
        throw Error("missing run");
      workflows.store.active.delete(id);
      return workflows.proposal(id);
    };
    const original = makeProposal({
      ...plan(),
      checks: [{ name: "test", command: "npm test" }],
    });
    const store = workflows.store;
    const view = deliveryObservation(
      f.binding,
      store.worktreeRoot,
      f.run,
      original.plan.goal,
    );
    const resources = new RepositoryCoordination(
      f.c,
      f.root,
      epoch,
      f.run,
      () => {},
      () => {
        throw Error("unexpected fault");
      },
    );
    const delivery = new WorkflowDelivery(view, resources, () => {});
    delivery.prepareHome();
    const sourceWorktree = await resources.mutate(
      f.binding.target.repository,
      new AbortController().signal,
      () => delivery.create(async (args) => f.git(...args)),
      () => true,
    );
    delivery.finish();
    // 2.5.8: same recorded and observed HEAD, no replay base or settlement manifest.
    delete view.workspace!.candidateBase;
    const sourceRun: WorkflowRun = {
      id: f.run,
      epoch,
      goal: original.plan.goal,
      status: "canceled",
      phase: "finished",
      steps: [],
      notice: "canceled",
      mergedCommit: null,
      humanReviewed: false,
      delivery: view,
      execution: store.contexts.capture(version),
    };
    store.write(store.path(f.run, "state.json"), sourceRun);
    const request = { continueFrom: f.run };
    const bind = (terms: typeof original.plan) => {
      const digest = proposalDigest(
        terms,
        original.delivery,
        original.roleModels,
      );
      store.persist(join(store.root, "proposals", `${original.id}.json`), {
        ...original,
        plan: terms,
        digest,
      });
      store.persist(store.path(f.run, "accepted.json"), {
        epoch,
        request: {
          action: "execute",
          proposalId: original.id,
          digest,
          grant: randomUUID(),
        },
      });
      return digest;
    };
    const { agreementVersion: _version, ...historical } = original.plan;
    for (const terms of [
      historical,
      { ...historical, verificationMode: "red-green" as const },
    ]) {
      bind(terms);
      expect(() => makeProposal(request)).toThrow(
        expect.objectContaining({
          detail: expect.stringContaining("read-only"),
        }),
      );
      expect(store.readProposal(original.id).plan).toEqual(terms);
    }
    const runner = runnerInputs(sourceWorktree, "", original.plan);
    writeFileSync(join(sourceWorktree, "product.txt"), "(3.0, 0.0, -2.0)\n");
    mkdirSync(join(sourceWorktree, "tests"));
    const test = "tests/test_spawn.cjs";
    const script = join(sourceWorktree, test);
    writeFileSync(script, "process.exit(1)\n");
    chmodSync(script, 0o755);
    unlinkSync(join(sourceWorktree, "a.txt"));
    const previous = {
      ...historical,
      verificationMode: "verify-green" as const,
    };
    const digest = bind(previous);
    const baselinePath = store.path(f.run, "acceptance-baseline.json");
    store.write(baselinePath, {
      ...recordBaseline(digest, runner, [test], {}),
      redExcerpt: "",
    });
    expect(makeProposal(request).continuation?.agreement).toBe(digest);
    expect(store.readProposal(original.id).plan).toEqual(previous);
    const authorized = bind({ ...original.plan, imageModel });
    store.persist(baselinePath, recordBaseline(authorized, runner, [test], {}));
    expect(makeProposal(request).plan.imageModel).toBeUndefined();
    expect(store.readProposal(original.id).plan.imageModel).toEqual(imageModel);
    bind(original.plan);
    const fixed = recordBaseline(original.digest, runner, [test], {});
    store.persist(baselinePath, fixed);
    expect(makeProposal(request, randomUUID()).plan.imageModel).toEqual(
      imageModel,
    );
    const proposal = makeProposal(request);
    expect(decodeWorkflowProposal(proposal)).toEqual(proposal);
    const observe = () =>
      observeContinuationSeed(store, proposal.plan, proposal.delivery!, f.root);
    const seed = observe();
    expect(seed.projection).toEqual(proposal.continuation);
    expect(seed.projection.base).toBe(f.base);
    expect(seed.projection.files).toEqual(["a.txt", "product.txt", test]);
    expect(readableProposal(proposal)).toContain(f.run);
    const target = join(f.home, "fresh-target");
    f.git("worktree", "add", "--detach", target, f.base);
    const live = {
      seed,
      delivery: {
        view: { worktreeRoot: target },
        assertTip: async () => f.head(target),
        assertWorkspace() {},
      },
      execution: sourceRun.execution,
      abort: new AbortController(),
      run: { id: proposal.id },
      routing: {},
      delivered: new Set(),
    } as unknown as Live;
    vi.spyOn(workflows.runner, "checkpoint").mockReturnValue({} as never);
    await restoreContinuation(store, workflows.runner, live, proposal);
    expect(live.routing.acceptance?.tests).toEqual([test]);
    expect(live.routing.acceptance?.frozenFiles).toEqual({});
    expect(readFileSync(join(target, test), "utf8")).toBe("process.exit(1)\n");
    if (process.platform !== "win32")
      expect(statSync(join(target, test)).mode & 0o111).not.toBe(0);
    expect(existsSync(join(target, "a.txt"))).toBe(false);
    expect(readFileSync(join(target, "product.txt"), "utf8")).toBe(
      "(3.0, 0.0, -2.0)\n",
    );
    expect(() =>
      observeContinuationSeed(
        store,
        proposal.plan,
        {
          target: { ...proposal.delivery!.target, branch: "refs/heads/other" },
        },
        f.root,
      ),
    ).toThrow();
    writeFileSync(join(sourceWorktree, "package.json"), "null");
    expect(observe).toThrow(
      expect.objectContaining({
        code: "invalid",
        detail: "continueFrom: Invalid manifest: package.json",
      }),
    );
    writeFileSync(
      join(sourceWorktree, "package.json"),
      JSON.stringify({ scripts: { test: "node -v" } }),
    );
    expect(observe).toThrow(
      expect.objectContaining({
        detail: expect.stringContaining("package script"),
      }),
    );
    unlinkSync(join(sourceWorktree, "package.json"));
    store.persist(baselinePath, { ...fixed, tests: [] });
    expect(observe).toThrow(
      expect.objectContaining({
        detail: expect.stringContaining("baseline does not match"),
      }),
    );
    store.persist(baselinePath, fixed);
    writeFileSync(script, "different");
    expect(observe().projection.digest).not.toBe(proposal.continuation?.digest);
    writeFileSync(script, "process.exit(1)\n");
    writeFileSync(join(sourceWorktree, "product.txt"), "tamper");
    expect(observe().projection.digest).not.toBe(proposal.continuation?.digest);
    writeFileSync(join(f.root, "other"), "unrelated");
    f.git("add", "other");
    f.git("commit", "-qm", "moved target");
    f.gitAt(sourceWorktree, "checkout", "--detach", f.head(f.root));
    expect(observe).toThrow("stale");
    view.workspace!.head = f.head(f.root);
    store.persist(store.path(f.run, "state.json"), sourceRun);
    expect(observe).toThrow(
      expect.objectContaining({
        detail: expect.stringContaining("actual base"),
      }),
    );
  } finally {
    lease.release();
  }
});

it("accepts compact continuations through Pi and rejects changes to inherited terms", () => {
  const request = { continueFrom: randomUUID() };
  const model = {
    epoch: randomUUID(),
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
  };
  expect(PLAN_PARAMETERS.properties).not.toHaveProperty("continueFrom");
  const decoded = validateToolArguments(
    {
      name: "cadence_deliver",
      parameters: deliverParameters({ continuable: true }),
      description: "",
    },
    {
      type: "toolCall",
      id: "continue",
      name: "cadence_deliver",
      arguments: { ...request, delivery: "local-merge" },
    },
  );
  expect(workflowProposalInput(decoded)).toEqual(request);
  expect(
    decodeWorkflowRequest({ action: "deliver", plan: request, model }),
  ).toEqual({ action: "deliver", plan: request, model });
  expect(() => workflowProposalInput(request, { answers: new Map() })).toThrow(
    "submitted",
  );
  expect(() =>
    workflowProposalInput({ ...request, acceptanceKind: "command" }),
  ).toThrow("acceptanceKind");
});

it("normalizes nullable compact plan fields before Pi validation without relaxing the execution DTO", () => {
  const continueFrom = randomUUID();
  const check = { name: "extra", command: "node -v" };
  const raw = {
    continueFrom,
    goal: null,
    checks: [{ ...check, tier: null, timeoutMs: null }],
  };
  const expected = { continueFrom, checks: [check] };
  const throughPi = (input: unknown) =>
    workflowProposalInput(
      validateToolArguments(
        {
          name: "cadence_deliver",
          parameters: deliverParameters({ continuable: true }),
          description: "",
        },
        {
          type: "toolCall",
          id: "compact",
          name: "cadence_deliver",
          arguments: JSON.parse(JSON.stringify(preparePlanArguments(input))),
        },
      ),
    );
  expect(workflowProposalInput(raw)).toEqual(expected);
  expect(throughPi(raw)).toEqual(expected);
  expect(throughPi({ ...raw, delivery: "local-merge" })).toEqual(expected);
  expect(() =>
    workflowProposalInput({ continueFrom, amendment: "unchanged" }),
  ).toThrow();
  expect(() => throughPi({ ...raw, delivery: "working-copy" })).toThrow(
    "local-merge",
  );
  const request = {
    action: "deliver",
    model: {
      epoch: randomUUID(),
      accessGeneration: 1,
      configRev: 1,
      catalogId: randomUUID(),
    },
    plan: expected,
  };
  expect(decodeWorkflowRequest(request)).toEqual(request);
  expect(() =>
    decodeWorkflowRequest({
      ...request,
      plan: { ...expected, checks: raw.checks },
    }),
  ).toThrow("timeoutMs");
});
it("keeps continuation diagnostics separate from result pages and other views", () => {
  const runId = randomUUID();
  for (const parse of [browserStatusToolInput, nativeStatusToolInput]) {
    expect(parse({ runId })).toEqual({ runId });
    for (const bad of [
      { runId, continuation: true },
      { continuation: true },
      { runId, stepId: "s" },
      { runId, proposal: true },
      { runId, continuation: 1 },
      { runId, offset: 12 },
      { runId, before: 1 },
    ])
      expect(() => parse(bad)).toThrow();
  }
  expect(stepToolInput({ runId, stepId: "s", page: 1 })).toEqual({
    runId,
    stepId: "s",
    page: 1,
  });
  expect(() => stepToolInput({ runId, stepId: "s", offset: 12 })).toThrow(
    /offset/u,
  );
});
it("refuses an index deletion even when the worktree restores the original bytes", async () => {
  const f = deliveryFixture();
  const baseBytes = readFileSync(join(f.root, "a.txt"));
  f.git("rm", "a.txt");
  writeFileSync(join(f.root, "a.txt"), baseBytes);
  const ambiguous = expect.objectContaining({
    detail: expect.stringContaining("ambiguous staged deletion"),
  });
  expect(() => retainedDelta(f.root, f.base, [])).toThrow(ambiguous);
  await expect(retainedDeltaAsync(f.root, f.base, [])).rejects.toThrow(
    ambiguous,
  );
});
