/** Real plan/receipt persistence and Git observations; no SDK, listener or worker. */
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { canonicalJson } from "../src/service/contracts/core.ts";
import { decodeWorkflowProposal } from "../src/service/contracts/workflow.ts";
import { Workflows } from "../src/service/workflows.ts";
import { deliveryFixture } from "./helpers/delivery-fixture.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";
import { plan } from "./helpers/workflow-plan.ts";

afterEach(() => vi.restoreAllMocks());
function fixture() {
  const f = deliveryFixture();
  // Local identity in this fabricated repository only; no user/global config.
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
  const execution = {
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
  };
  const originals: Promise<unknown>[] = [];
  const options = {
    cwd: f.root,
    coordination: f.c,
    owner: {
      lease,
      state: "idle",
      trackConversation(p: Promise<unknown>) {
        originals.push(p);
      },
    },
    contexts: { capture: () => execution },
    models: {
      workerSettings: () => fixtureRuntime(),
      assertCurrent() {},
    },
    secrets: () => [],
  } as unknown as ConstructorParameters<typeof Workflows>[0];
  const workflows = new Workflows(options);
  const execute = vi
    .spyOn(
      Workflows.prototype as unknown as {
        execute(): Promise<{ status: "settled" }>;
      },
      "execute",
    )
    .mockResolvedValue({ status: "settled" });
  const definition = plan();
  return {
    ...f,
    workflows,
    definition,
    version,
    lease,
    epoch,
    execute,
    close: async () => {
      await Promise.all(originals);
      lease.release();
    },
  };
}
it("deliver binds the complete target and repeated deliver with the same commandId observes one accepted run", {
  tags: ["slow"],
}, async () => {
  const f = fixture();
  try {
    const id = randomUUID(),
      request = {
        action: "deliver" as const,
        plan: f.definition,
        model: f.version,
      };
    const a = f.workflows.command(id, f.epoch, request),
      b = f.workflows.command(id, f.epoch, request);
    expect(a).toEqual(b);
    if (a.kind !== "workflow" || a.response.type !== "run")
      throw new Error("run");
    const proposal = f.workflows.proposal(id);
    expect(decodeWorkflowProposal(proposal)).toEqual(proposal);
    expect(proposal.delivery?.target).toMatchObject({
      branch: "refs/heads/main",
      repository: f.binding.target.repository,
    });
    expect(a.response.run.delivery?.taskBranch).toContain(id);
    expect(a.response.run.delivery?.binding.target).toMatchObject({
      ...proposal.delivery?.target,
      head: f.base,
    });
    expect(existsSync(a.response.run.delivery?.worktreeRoot ?? "")).toBe(false);
    await Promise.resolve();
    expect(f.execute).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

it("a retained agreement without named placement stays readable", async () => {
  const f = fixture();
  try {
    const id = randomUUID();
    f.workflows.command(id, f.epoch, {
      action: "deliver",
      plan: f.definition,
      model: f.version,
    });
    const proposal = f.workflows.proposal(id);
    const path = join(
      f.c.directory,
      "workflows-v1",
      "proposals",
      `${proposal.id}.json`,
    );
    const saved = f.c.files.read(path);
    if (!saved) throw new Error("fixture");
    const old = structuredClone(proposal);
    delete old.delivery;
    f.c.files.replace(path, saved, canonicalJson(old));
    expect(f.workflows.proposal(old.id)).toEqual(old);
  } finally {
    await f.close();
  }
});

it("local-merge starts beside the checkout without waiting on the checkout gate even when the target branch moves after admission", {
  tags: ["slow"],
}, async () => {
  const f = fixture();
  const engine = f.workflows as any;
  const acquire = vi.fn(async () => {
    throw Error("local-merge should not acquire the checkout gate on start");
  });
  engine.o.gate = { acquire };
  f.execute.mockRestore();
  const implement = vi.spyOn(engine, "implement").mockResolvedValue(undefined);
  try {
    // Advance target branch externally right before/around execution start.
    const id = randomUUID();
    f.workflows.command(id, f.epoch, {
      action: "deliver",
      plan: f.definition,
      model: f.version,
    });
    const live = engine.store.active.get(id);
    expect(live).toBeDefined();
    writeFileSync(join(f.root, "sibling.txt"), "external movement\n");
    f.git("add", ".");
    f.git("commit", "-qm", "external movement");
    const movedHead = f.head(f.root);
    await live.original;
    const observation = f.workflows.view(id);
    if (observation.kind !== "workflow" || observation.response.type !== "run")
      throw Error("run");
    expect(observation.response.run.status).toBe("completed");
    expect(implement).toHaveBeenCalledOnce();
    expect(acquire).not.toHaveBeenCalled();
    expect(live.delivery.candidateBase()).toBe(f.base);
    expect(f.git("rev-parse", "HEAD")).toBe(movedHead);
  } finally {
    await f.close();
  }
});

it("working-copy waits for checkout access and refuses with stale if declared targets changed before start", {
  tags: ["slow"],
}, async () => {
  const f = fixture();
  const engine = f.workflows as any;
  let release!: () => void;
  const permit = new Promise<void>((resolve) => {
    release = resolve;
  });
  engine.o.gate = {
    acquire: async () => {
      await permit;
      return { assertHeld() {}, release() {} };
    },
  };
  f.execute.mockRestore();
  const implement = vi.spyOn(engine, "implement").mockResolvedValue(undefined);
  try {
    writeFileSync(join(f.root, "notes.md"), "initial\n");
    const id = randomUUID();
    f.workflows.command(id, f.epoch, {
      action: "deliver",
      plan: {
        ...f.definition,
        delivery: "working-copy",
        documents: ["notes.md"],
      },
      model: f.version,
    });
    await Promise.resolve();
    const live = engine.store.active.get(id);
    expect(live).toBeDefined();
    writeFileSync(join(f.root, "notes.md"), "mutated while waiting for gate\n");
    release();
    await live.original;
    const observation = f.workflows.view(id);
    if (observation.kind !== "workflow" || observation.response.type !== "run")
      throw Error("run");
    const { run } = observation.response;
    expect(implement).not.toHaveBeenCalled();
    expect(run.status).toBe("failed");
    expect(run.notice).toContain("Declared targets changed");
  } finally {
    release();
    await f.close();
  }
});
