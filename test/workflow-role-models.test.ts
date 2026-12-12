import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ModelSelector } from "../src/service/contracts/domain.ts";
import { decodeWorkbenchCommand } from "../src/service/contracts/workbench.ts";
import {
  decodeWorkflowRequest,
  type WorkflowRequest,
} from "../src/service/contracts/workflow.ts";
import {
  readRoleSettings,
  writeRoleSetting,
} from "../src/service/server-config.ts";
import { Workbench } from "../src/service/workbench.ts";
import { workerModel } from "../src/service/workflows/role-models.ts";
import { Workflows } from "../src/service/workflows.ts";
import { deliveryFixture } from "./helpers/delivery-fixture.ts";
import { deferred } from "./helpers/service-http-fixture.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";
import { plan } from "./helpers/workflow-plan.ts";

const first: ModelSelector = {
  provider: "pi",
  model: "reviewer",
  api: "openai-responses",
  thinking: "high",
};
const second = { ...first, model: "peer" };
it("changes only the selected .env line through its original link, refusing stale edits and duplicate or non-selector data", () => {
  const dir = mkdtempSync(join(tmpdir(), "env-"));
  const real = join(dir, "dotfile"),
    path = join(dir, ".env");
  const other =
    "# user file\r\nCADENCE_PORT=18765\r\nCADENCE_TOKEN=preserved\r\nSUBAGENT_MODEL=unused\r\nCADENCE_MODEL_REVIEW=retained\r\n";
  writeFileSync(real, other);
  symlinkSync(real, path);
  writeRoleSetting(path, "implementation", null, first);
  expect(readRoleSettings(path)).toEqual({ implementation: first });
  if (process.platform !== "win32")
    expect(statSync(real).mode & 0o777).toBe(0o600);
  writeFileSync(
    real,
    other + `CADENCE_MODEL_IMPLEMENTATION='${JSON.stringify(second)}'\r\n`,
  );
  expect(readRoleSettings(path)).toEqual({ implementation: second });
  expect(() => writeRoleSetting(path, "implementation", first, null)).toThrow(
    "stale",
  );
  writeRoleSetting(path, "implementation", second, null);
  expect(readFileSync(real, "utf8")).toBe(other);
  for (const bad of [
    JSON.stringify({ ...first, apiKey: "not allowed" }),
    `${JSON.stringify(first)}\nCADENCE_MODEL_IMPLEMENTATION=${JSON.stringify(second)}`,
  ]) {
    writeFileSync(real, other + `CADENCE_MODEL_IMPLEMENTATION=${bad}`);
    expect(() => readRoleSettings(path)).toThrow("corrupt-selected");
  }
});
function owner() {
  const f = deliveryFixture(),
    epoch = f.epoch,
    version = f.execution.version;
  f.execution.model = {
    ...first,
    model: "conversation",
    sourceSelectionId: randomUUID(),
  };
  f.git("config", "user.name", "Fixture");
  f.git("config", "user.email", "fixture@example.invalid");
  const sourceSelectionId = randomUUID();
  const launches: ModelSelector[] = [];
  const options = {
    coordination: f.c,
    cwd: f.root,
    roleConfig: join(f.home, ".env"),
    owner: {
      state: "idle",
      lease: { assert() {}, registration: { epoch } },
      trackConversation(p: Promise<unknown>) {
        void p.catch(() => {});
      },
    },
    contexts: { capture: () => f.execution },
    choice: { snapshot: () => ({ version }) },
    models: {
      assertCurrent() {},
      workerSettings: fixtureRuntime,
      retainSelection: (s: ModelSelector) => ({ ...s, sourceSelectionId }),
      catalog: () => ({
        entries: [first, second].map((s) => ({
          ...s,
          eligibility: "candidate",
          thinking: [{ level: "high", selectable: true }],
        })),
      }),
      prepareTracked: ({ request }: { request: { model: ModelSelector } }) => {
        launches.push(request.model);
        return {
          result: Promise.resolve({
            status: "refused",
            error: { code: "auth-unavailable" },
          }),
          settled: Promise.resolve(),
        };
      },
    },
    secrets: () => [],
  };
  f.c.files.directory(f.c.directory, true);
  const workflows = new Workflows(
    options as unknown as ConstructorParameters<typeof Workflows>[0],
  );
  const bench = Object.create(Workbench.prototype) as Workbench;
  Object.assign(bench, {
    workflows,
    o: options,
  });
  const caller = {
    authority: "browser" as const,
    attachmentId: randomUUID(),
    accessGeneration: 1,
  };
  function command(request: WorkflowRequest, id = randomUUID()) {
    const r = workflows.command(id, epoch, request);
    if (r.kind !== "workflow") throw Error("workflow");
    return r.response;
  }
  return {
    ...f,
    env: options.roleConfig,
    workflows,
    bench,
    caller,
    command,
    launches,
  };
}
it("binds role defaults and thinking adjustment into approval; changes future diagnosis workers without replay, resetting evidence, or writing the defaults", async () => {
  const f = owner();
  const { workflows, bench, caller, command, env, epoch } = f;
  const original = vi
    .spyOn(workflows, "execute")
    .mockResolvedValue({ status: "settled" } as never);
  const requested = { ...first, thinking: "xhigh" } as const;
  writeFileSync(env, `CADENCE_MODEL_DIAGNOSIS=${JSON.stringify(requested)}\n`);
  const proposal = command({
    action: "propose",
    plan: plan(),
    model: f.execution.version,
  });
  if (proposal.type !== "proposal") throw Error("proposal");
  const p = proposal.proposal;
  expect(bench.read({ kind: "workflow-role-settings" })).toEqual({
    kind: "workflow-role-settings",
    epoch,
    roles: { diagnosis: requested },
  });
  expect(p.roleModels).toEqual({
    diagnosis: {
      requested,
      selected: { ...first, sourceSelectionId: expect.any(String) },
    },
  });
  const prepare = {
    action: "prepare" as const,
    proposalId: p.id,
    digest: p.digest,
  };
  const save = {
    kind: "workflow-role-save" as const,
    commandId: randomUUID(),
    epoch,
    role: "diagnosis" as const,
    expected: requested,
    choice: second,
  };
  bench.command(save, caller);
  expect(readRoleSettings(env)).toEqual({ diagnosis: second });
  expect(() => command(prepare)).toThrow("stale");
  expect(workflows.revalidate(randomUUID(), p, p.model).digest).not.toBe(
    p.digest,
  );
  writeRoleSetting(env, "diagnosis", second, requested);
  const grant = command(prepare);
  if (grant.type !== "grant") throw Error("grant");
  const id = randomUUID();
  command({ ...prepare, action: "execute", grant: grant.grant }, id);
  await workflows.join(id);
  const live = workflows.store.active.get(id);
  if (!live?.delivery || !live.run.delivery) throw Error("missing delivery");
  const worktree = live.run.delivery.worktreeRoot;
  live.delivery.prepareHome();
  await live.delivery.create(async (args) => f.git(...args));
  const candidateBefore = f.head(worktree);
  const rejected = workflows.runner.step(live, "first round", "diagnosis");
  Object.assign(rejected, { status: "failed", model: first });
  const ledger = { open: ["F01"], examples: ["AC-3"] };
  workflows.store.persist(
    workflows.store.path(id, "review-ledger.json"),
    ledger,
  );
  const change = {
    kind: "workflow-role-change" as const,
    commandId: randomUUID(),
    role: "diagnosis" as const,
    epoch,
    runId: id,
    confirmed: true as const,
    revision: 0,
    choice: second,
  };
  expect(() => bench.command(change)).toThrow("forbidden");
  expect(() =>
    bench.command(change, { ...caller, authority: "local" }),
  ).toThrow("forbidden");
  expect(() =>
    decodeWorkflowRequest({ action: "workflow-role-change", ...change }),
  ).toThrow();
  expect(() =>
    decodeWorkbenchCommand({ ...change, confirmed: false }),
  ).toThrow();
  // Keep an original auth preparation in flight while the browser changes the
  // binding. Its settlement still belongs to the original model and step.
  const entered = deferred(),
    release = deferred();
  const models = workflows.store.o.models;
  const prepareModel = models.prepareTracked.bind(models);
  vi.spyOn(models, "prepareTracked").mockImplementationOnce((input) => {
    const original = prepareModel(input);
    entered.resolve();
    return {
      result: release.promise.then(() => original.result),
      settled: release.promise.then(() => original.settled),
    };
  });
  const preparing = workflows.runner.worker(
    live,
    worktree,
    "in-flight",
    "Check the open issue.",
    true,
    p.model,
    undefined,
    "diagnosis",
  );
  await entered.promise;
  try {
    bench.command(change, caller);
    expect(() => bench.command(change, caller)).toThrow("stale");
    expect(live.run.steps).toEqual([
      rejected,
      expect.objectContaining({ model: first, status: "running" }),
    ]);
    expect(live.abort.signal.aborted).toBe(false);
  } finally {
    release.resolve();
    await expect(preparing).rejects.toThrow(
      /diagnosis: pi\/reviewer.*auth-unavailable/,
    );
  }
  expect(live.run.delivery?.worktreeRoot).toBe(worktree);
  expect(original).toHaveBeenCalledTimes(1);
  expect(readRoleSettings(env)).toEqual({ diagnosis: requested });
  expect(workerModel(workflows.store, live, "implementation")).toEqual(
    f.execution.model,
  );
  // At the real auth-preparation boundary the next diagnosis uses exactly the new
  // model. A refusal ends the attempt, never substituting the conversation model.
  await expect(
    workflows.runner.worker(
      live,
      worktree,
      "next-round",
      "Review the same candidate.",
      true,
      p.model,
      undefined,
      "diagnosis",
    ),
  ).rejects.toThrow(/diagnosis: pi\/peer.*auth-unavailable/);
  expect(f.launches).toMatchObject([first, second]);
  expect(
    JSON.parse(
      readFileSync(workflows.store.path(id, "review-ledger.json"), "utf8"),
    ),
  ).toEqual(ledger);
  const view = workflows.view(id);
  if (view.kind !== "workflow" || view.response.type !== "run")
    throw Error("view");
  expect(view.response.run.modelChanges).toEqual([
    expect.objectContaining({
      commandId: change.commandId,
      attachmentId: caller.attachmentId,
      from: first,
      to: second,
      inherited: false,
    }),
  ]);
  expect(f.head(worktree)).toBe(candidateBefore);
  expect(view.response.run.steps.map((s) => s.model)).toEqual([
    first,
    first,
    second,
  ]);
  bench.command(
    { ...change, commandId: randomUUID(), revision: 1, choice: null },
    caller,
  );
  expect(workerModel(workflows.store, live, "diagnosis")).toEqual(
    f.execution.model,
  );
  live.abort.abort();
  expect(() =>
    bench.command({ ...change, commandId: randomUUID(), revision: 2 }, caller),
  ).toThrow("stale");
});
it("an unavailable configured research model settles the admitted run without a worker or fallback", async () => {
  const f = owner();
  writeRoleSetting(f.env, "research", null, { ...first, model: "absent" });
  const id = randomUUID();
  f.command(
    {
      action: "research",
      goal: "Read",
      questions: ["Where?"],
      model: f.execution.version,
    },
    id,
  );
  await f.workflows.join(id);
  const result = f.workflows.view(id);
  expect(result).toMatchObject({
    response: {
      run: {
        status: "failed",
        notice: expect.stringMatching(/research: pi\/absent.*unavailable/),
        steps: [],
      },
    },
  });
  expect(f.launches).toEqual([]);
});
