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
} from "../src/coordinator-status.ts";
import {
  PLAN_PARAMETERS,
  preparePlanArguments,
} from "../src/coordinator-tools.ts";
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import {
  decodeFrozenTestDefect,
  decodeWorkflowPlan,
  decodeWorkflowProposal,
  decodeWorkflowRequest,
  readableWorkflowPlan,
  type WorkflowRun,
  workflowPlanInput,
  workflowProposalInput,
} from "../src/service/contracts/workflow.ts";
import { RepositoryCoordination } from "../src/service/repository-coordination.ts";
import {
  amendedTest,
  freezeInputs,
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
import {
  applySeedStage,
  observeContinuationSeed,
} from "../src/service/workflow-seed.ts";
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

it("observes, verifies, seeds and witnesses retained worktree deltas while rejecting unsafe or mutated sources", () =>
  exerciseContinuation(false));
it("restores test obligations without freezing bytes after verify-green feedback", () =>
  exerciseContinuation(true));

async function exerciseContinuation(verifyGreen: boolean) {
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
    const makeProposal = (input: ReturnType<typeof workflowProposalInput>) => {
      const id = randomUUID();
      const result = workflows.command(id, epoch, {
        action: "deliver",
        plan: input,
        model: version,
      });
      if (result.kind !== "workflow" || result.response.type !== "run")
        throw Error("missing run");
      workflows.store.active.delete(id);
      return workflows.proposal(id);
    };
    const original = makeProposal({
      ...plan(),
      ...(verifyGreen ? { verificationMode: "verify-green" } : {}),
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
    store.write(store.path(f.run, "accepted.json"), {
      epoch,
      request: {
        action: "execute",
        proposalId: original.id,
        digest: original.digest,
        grant: randomUUID(),
      },
    });
    const runner = runnerInputs(sourceWorktree, "", original.plan);
    writeFileSync(join(sourceWorktree, "product.txt"), "(3.0, 0.0, -2.0)\n");
    mkdirSync(join(sourceWorktree, "tests"));
    const test = "tests/test_spawn.cjs";
    const script = join(sourceWorktree, test);
    writeFileSync(script, "process.exit(1)\n");
    chmodSync(script, 0o755);
    unlinkSync(join(sourceWorktree, "a.txt"));
    const fixed = recordBaseline(
      original.digest,
      runner,
      [test],
      verifyGreen ? {} : freezeInputs(sourceWorktree, [test]),
      verifyGreen ? "" : "red",
    );
    store.write(store.path(f.run, "acceptance-baseline.json"), fixed);
    const request = { continueFrom: f.run };
    const proposal = makeProposal(request);
    expect(decodeWorkflowProposal(proposal)).toEqual(proposal);
    const observe = () =>
      observeContinuationSeed(store, proposal.plan, proposal.delivery!, f.root);
    const seed = observe();
    expect(seed.projection).toEqual(proposal.continuation);
    expect(seed.projection.base).toBe(f.base);
    expect(seed.projection.frozen).toEqual(verifyGreen ? [] : [test]);
    expect(seed.projection.files).toEqual(["a.txt", "product.txt", test]);
    expect(readableProposal(proposal)).toContain(f.run);
    const target = join(f.home, "fresh-target");
    f.git("worktree", "add", "--detach", target, f.base);
    if (verifyGreen) {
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
      expect(readFileSync(join(target, test), "utf8")).toBe(
        "process.exit(1)\n",
      );
      return;
    }
    applySeedStage(target, seed, "tests");
    expect(existsSync(join(target, test))).toBe(true);
    expect(existsSync(join(target, "product.txt"))).toBe(false);
    expect(existsSync(join(target, "a.txt"))).toBe(true);
    if (process.platform !== "win32")
      expect(statSync(join(target, test)).mode & 0o111).not.toBe(0);
    applySeedStage(target, seed, "implementation");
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
    writeFileSync(script, "different");
    expect(observe).toThrow(
      expect.objectContaining({
        detail: expect.stringContaining("frozen input"),
      }),
    );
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
}

it("keeps exact replacements bounded, unambiguous and independent of new text", () => {
  const path = "tests/test.cjs";
  const change = (oldText: string, newText: string) => ({
    path,
    oldText,
    newText,
  });
  const input = Buffer.from("first\r\nsecond\r\n");
  expect(
    amendedTest(input, [
      change("second", "last"),
      change("first", "second\ninserted"),
    ]).toString(),
  ).toBe("second\r\ninserted\r\nlast\r\n");
  expect(() =>
    amendedTest(input, [change("first", "x"), change("fir", "y")]),
  ).toThrow("Overlapping");
  expect(() => amendedTest(input, [change("missing", "x")])).toThrow(
    "exactly once",
  );
  expect(() => amendedTest(input, [change("s", "x")])).toThrow("exactly once");
  expect(() => amendedTest(input, [change("first", "it.skip()")])).toThrow(
    "skip",
  );
  const amendment = {
    kind: "frozen-test-defect",
    reason: "literal",
    evidence: "log",
    preservation: "shape",
    changes: [change("first", "x")],
  };
  expect(() => decodeFrozenTestDefect({ ...amendment, changes: [] })).toThrow(
    "changes",
  );
  expect(() =>
    decodeFrozenTestDefect({
      ...amendment,
      changes: [change("first", "x".repeat(4097))],
    }),
  ).toThrow("newText");
  for (const bad of [
    "\r",
    "\r\n",
    "\x1b",
    "\u0085",
    "\u202e",
    "\u2066",
    "\u200f",
  ]) {
    for (const key of ["reason", "preservation", "evidence"])
      expect(() =>
        decodeFrozenTestDefect({ ...amendment, [key]: `unsafe${bad}` }),
      ).toThrow(key);
    for (const edit of [
      change(`first${bad}`, "x"),
      change("first", `x${bad}`),
    ]) {
      expect(() =>
        decodeFrozenTestDefect({ ...amendment, changes: [edit] }),
      ).toThrow("changes[0]");
      expect(() => amendedTest(input, [edit])).toThrow();
    }
  }
  const literal = { ...amendment, changes: [change("first", "\tx\ny ")] };
  expect(decodeFrozenTestDefect(literal)).toEqual(literal);
  const request = { continueFrom: randomUUID(), amendment };
  const model = {
    epoch: randomUUID(),
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
  };
  const decoded = validateToolArguments(
    { name: "cadence_deliver", parameters: PLAN_PARAMETERS, description: "" },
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
    amendment: "unchanged",
  };
  const expected = { continueFrom, checks: [check], amendment: "unchanged" };
  const throughPi = (input: unknown) =>
    workflowProposalInput(
      validateToolArguments(
        {
          name: "cadence_deliver",
          parameters: PLAN_PARAMETERS,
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
  expect(
    throughPi({ ...raw, amendment: null, delivery: "local-merge" }),
  ).toEqual({ continueFrom, checks: [check] });
  expect(() => throughPi({ ...raw, amendment: false })).toThrow("amendment");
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
  const request = { runId: randomUUID(), continuation: true };
  for (const parse of [browserStatusToolInput, nativeStatusToolInput]) {
    expect(parse(request)).toEqual(request);
    for (const bad of [
      { continuation: true },
      { ...request, stepId: "s" },
      { ...request, proposal: true },
      { ...request, continuation: 1 },
    ])
      expect(() => parse(bad)).toThrow();
  }
  expect(() => browserStatusToolInput({ ...request, offset: 12 })).toThrow();
  expect(() => nativeStatusToolInput({ ...request, before: 1 })).toThrow();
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
