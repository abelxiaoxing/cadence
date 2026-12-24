import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  CadencePreferences,
  preferencesStore,
} from "../src/cadence-preferences.ts";
import type { ModelSelector } from "../src/service/contracts/domain.ts";
import {
  decodeWorkbenchCommand,
  type WorkbenchCommand,
  type WorkbenchRead,
} from "../src/service/contracts/workbench.ts";
import {
  decodeWorkflowRequest,
  type WorkflowRequest,
} from "../src/service/contracts/workflow.ts";
import { ConversationContexts } from "../src/service/conversation-contexts.ts";
import { Conversations } from "../src/service/conversations.ts";
import {
  readRoleSettings,
  writeRoleSetting,
} from "../src/service/server-config.ts";
import { Workbench } from "../src/service/workbench.ts";
import {
  coordinatorModel,
  workerModel,
} from "../src/service/workflows/role-models.ts";
import { Workflows } from "../src/service/workflows.ts";
import { ServiceClient } from "../src/service-client.ts";
import { httpOutputLimit } from "../src/service-wire.ts";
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
    `${other}CADENCE_MODEL_IMPLEMENTATION='${JSON.stringify(second)}'\r\n`,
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
    writeFileSync(real, `${other}CADENCE_MODEL_IMPLEMENTATION=${bad}`);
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
it("binds role defaults and thinking adjustment into approval; changes future planning workers without replay, resetting evidence, or writing the defaults", async () => {
  const f = owner();
  const { workflows, bench, caller, command, env, epoch } = f;
  const original = vi
    .spyOn(workflows, "execute")
    .mockResolvedValue({ status: "settled" } as never);
  const requested = { ...first, thinking: "xhigh" } as const;
  writeFileSync(env, `CADENCE_MODEL_PLANNING=${JSON.stringify(requested)}\n`);
  expect(bench.read({ kind: "workflow-role-settings" })).toEqual({
    kind: "workflow-role-settings",
    epoch,
    roles: { planning: requested },
    defaultModel: null,
    favoriteModels: [],
  });
  const save = {
    kind: "workflow-role-save" as const,
    commandId: randomUUID(),
    epoch,
    role: "planning" as const,
    expected: requested,
    choice: second,
  };
  bench.command(save, caller);
  // Saving writes to settings.json cleanly without mutating the .env file.
  expect(CadencePreferences.forConfig(env).readSettings().roles).toEqual({
    planning: second,
  });
  expect(readRoleSettings(env)).toEqual({ planning: requested });
  // Restore `requested` into settings.json (with its xhigh thinking) for the delivery test below.
  bench.command(
    {
      kind: "workflow-role-save",
      commandId: randomUUID(),
      epoch,
      role: "planning",
      expected: second,
      choice: first,
    },
    caller,
  );
  // Also write requested directly so xhigh adjustment is exercised on bindRoles.
  CadencePreferences.forConfig(env).saveRole("planning", first, requested);
  const id = randomUUID();
  command({ action: "deliver", plan: plan(), model: f.execution.version }, id);
  const p = workflows.proposal(id);
  expect(p.roleModels).toEqual({
    planning: {
      requested,
      selected: { ...first, sourceSelectionId: expect.any(String) },
    },
  });
  await workflows.join(id);
  const live = workflows.store.active.get(id);
  if (!live?.delivery || !live.run.delivery) throw Error("missing delivery");
  const worktree = live.run.delivery.worktreeRoot;
  live.delivery.prepareHome();
  await live.delivery.create(async (args) => f.git(...args));
  const candidateBefore = f.head(worktree);
  const rejected = workflows.runner.step(live, "first round", "planning");
  Object.assign(rejected, { status: "failed", model: first });
  const ledger = { open: ["F01"], examples: ["AC-3"] };
  workflows.store.persist(
    workflows.store.path(id, "review-ledger.json"),
    ledger,
  );
  const change = {
    kind: "workflow-role-change" as const,
    commandId: randomUUID(),
    role: "planning" as const,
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
    "planning",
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
      /planning: pi\/reviewer.*auth-unavailable/,
    );
  }
  expect(live.run.delivery?.worktreeRoot).toBe(worktree);
  expect(original).toHaveBeenCalledTimes(1);
  expect(readRoleSettings(env)).toEqual({ planning: requested });
  expect(workerModel(workflows.store, live, "implementation")).toEqual(
    f.execution.model,
  );
  // At the real auth-preparation boundary the next planning uses exactly the new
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
      "planning",
    ),
  ).rejects.toThrow(/planning: pi\/peer.*auth-unavailable/);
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
  expect(workerModel(workflows.store, live, "planning")).toEqual(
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
it("stores coordinator role and Cadence preferences (defaultModel, favoriteModels) in settings.json without mutating .env", () => {
  const f = owner();
  const { bench, caller, workflows, env, epoch } = f;
  // Unset coordinator returns null (inherits conversation model).
  expect(coordinatorModel(workflows.store)).toBeNull();
  // Save coordinator role cleanly to settings.json.
  bench.command(
    {
      kind: "workflow-role-save",
      commandId: randomUUID(),
      epoch,
      role: "coordinator",
      expected: null,
      choice: first,
    },
    caller,
  );
  expect(coordinatorModel(workflows.store)).toMatchObject(first);
  // Save defaultModel and favoriteModels into settings.json.
  bench.command(
    {
      kind: "cadence-preferences-save",
      commandId: randomUUID(),
      epoch,
      defaultModel: second,
      favoriteModels: ["pi/reviewer", "pi/peer"],
    },
    caller,
  );
  expect(bench.read({ kind: "workflow-role-settings" })).toEqual({
    kind: "workflow-role-settings",
    epoch,
    roles: { coordinator: first },
    defaultModel: second,
    favoriteModels: ["pi/reviewer", "pi/peer"],
  });
  // Coordinator is conversation-level, not a mid-run worker override.
  expect(() =>
    bench.command(
      {
        kind: "workflow-role-change",
        commandId: randomUUID(),
        epoch,
        role: "coordinator",
        runId: randomUUID(),
        revision: 0,
        confirmed: true,
        choice: second,
      },
      caller,
    ),
  ).toThrow("forbidden");
  // Clearing coordinator returns to inheriting conversation model.
  bench.command(
    {
      kind: "workflow-role-save",
      commandId: randomUUID(),
      epoch,
      role: "coordinator",
      expected: first,
      choice: null,
    },
    caller,
  );
  expect(coordinatorModel(workflows.store)).toBeNull();
  // .env was never created/touched by settings.json updates.
  expect(readRoleSettings(env)).toEqual({});
});

it("named server settings isolate defaultModel across Workbench, ConversationContexts, local caller bounds, reload-models routing, and Conversations.send coordinator overrides", async () => {
  const f = owner();
  const agentDir = join(f.home, "agent");
  const namedEnv = join(agentDir, "cadence", "servers", "work.env");
  mkdirSync(join(agentDir, "cadence", "servers"), { recursive: true });
  writeFileSync(namedEnv, "CADENCE_PORT=19001\n");
  const catalogEntries = [first, second].map((s) => ({
    ...s,
    eligibility: "candidate" as const,
    thinking: [{ level: "high" as const, selectable: true }],
  }));
  const reloadCalls: (boolean | undefined)[] = [];
  const namedVersion = {
    epoch: f.epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
  };
  const retainedSelections = new Map<
    string,
    ModelSelector & { sourceSelectionId: string }
  >();
  const ensureRetained = (s: ModelSelector) => {
    const k = JSON.stringify(s);
    let existing = retainedSelections.get(k);
    if (!existing) {
      existing = { ...s, sourceSelectionId: randomUUID() };
      retainedSelections.set(k, existing);
    }
    return existing;
  };
  let selectedChoice: (ModelSelector & { sourceSelectionId: string }) | null =
    null;
  const modelsStub = {
    catalogGeneration: 1,
    assertCurrent() {},
    workerSettings: fixtureRuntime,
    retainedSelection: ensureRetained,
    retainSelection: ensureRetained,
    catalog: () => ({
      status: "complete" as const,
      entries: catalogEntries,
      withheld: 0,
    }),
    reloadCatalog: async (opts?: { refreshNetwork?: boolean }) => {
      reloadCalls.push(opts?.refreshNetwork);
    },
    prepareTracked: () => ({
      result: Promise.resolve({
        status: "refused",
        error: { code: "auth-unavailable" },
      }),
      settled: Promise.resolve(),
    }),
  };
  const choiceStub = {
    snapshot: () => ({ version: namedVersion, selected: selectedChoice }),
    catalog: () => ({
      version: namedVersion,
      selected: selectedChoice,
      status: "complete" as const,
      entries: catalogEntries,
      withheld: 0,
      remembered: preferencesStore(agentDir, namedEnv)?.read() ?? null,
    }),
    choose: ({ choice }: { choice: ModelSelector }) => {
      selectedChoice = ensureRetained(choice);
      return { version: namedVersion, selected: selectedChoice };
    },
  };
  const ownerStub = {
    state: "idle",
    lease: { assert() {}, registration: { epoch: f.epoch } },
    trackConversation(p: Promise<unknown>) {
      void p.catch(() => {});
    },
    trackWork(p: Promise<unknown>) {
      void p.catch(() => {});
    },
  };
  const contexts = new ConversationContexts({
    coordination: f.c,
    owner: ownerStub as never,
    models: modelsStub as never,
    choice: choiceStub as never,
    cwd: f.root,
    agentDir,
    roleConfig: namedEnv,
    secrets: () => [],
  });
  const namedWorkflows = new Workflows({
    coordination: f.c,
    owner: ownerStub as never,
    models: modelsStub as never,
    choice: choiceStub as never,
    contexts,
    cwd: f.root,
    agentDir,
    roleConfig: namedEnv,
    secrets: () => [],
    gate: {} as never,
    hostUrl: new URL("file:///unused"),
  } as never);
  const bench = Object.create(Workbench.prototype) as Workbench;
  Object.assign(bench, {
    workflows: namedWorkflows,
    contexts,
    o: {
      owner: ownerStub,
      models: modelsStub,
      choice: choiceStub,
      agentDir,
      roleConfig: namedEnv,
    },
  });

  // 1. Named service preferences write exclusively to servers/work.settings.json,
  //    never default cadence/settings.json, and ConversationContexts reads that exact store.
  const localCaller = {
    authority: "local" as const,
    attachmentId: randomUUID(),
    accessGeneration: 1,
  };
  // Local callers may save defaultModel (including replaceCorrupt), never favoriteModels.
  expect(() =>
    bench.command(
      {
        kind: "cadence-preferences-save",
        commandId: randomUUID(),
        epoch: f.epoch,
        favoriteModels: ["pi/reviewer"],
      },
      localCaller,
    ),
  ).toThrow("forbidden");
  await bench.command(
    {
      kind: "cadence-preferences-save",
      commandId: randomUUID(),
      epoch: f.epoch,
      defaultModel: second,
    },
    localCaller,
  );
  expect(CadencePreferences.forConfig(namedEnv).read()).toEqual(second);
  expect(new CadencePreferences(agentDir).read()).toBeNull();
  const convId = randomUUID();
  const convCatalog = contexts.catalog({ id: convId, cwd: f.root });
  expect(convCatalog.remembered).toEqual(second);

  // 2. ServiceClient.models routes read reload to GET reload-models and refreshNetwork to POST reload-models.
  const client = new ServiceClient({
    workbenchRead: async (req: WorkbenchRead) => ({
      kind: "ok",
      value: await bench.read(req),
    }),
    workbenchCommand: async (cmd: WorkbenchCommand) => ({
      kind: "ok",
      value: await bench.command(cmd, f.caller),
    }),
  } as never);
  const localReload = await client.models(undefined, undefined, true, false);
  expect(localReload.kind).toBe("ok");
  expect(reloadCalls).toEqual([false]);
  const netReload = await client.models(undefined, undefined, true, true);
  expect(netReload.kind).toBe("ok");
  expect(reloadCalls).toEqual([false, true]);
  expect(httpOutputLimit("workbenchCommand")).toBe(2 * 1024 * 1024);
  expect(
    httpOutputLimit("workbenchCommand", {
      kind: "ok",
      value: { kind: "reloaded-models" },
    }),
  ).toBe(2 * 1024 * 1024);
  expect(
    httpOutputLimit("workbenchCommand", {
      kind: "ok",
      value: { kind: "accepted" },
    }),
  ).toBe(512 * 1024);

  // 3. Conversations.send uses coordinatorModel override for Cadence turns without mutating context.model,
  //    leaves ordinary turns on context.model, and refuses when coordinator points to an unavailable model.
  const dispatched: ModelSelector[] = [];
  const conversations = new Conversations({
    contexts,
    coordination: f.c,
    owner: ownerStub as never,
    models: modelsStub as never,
    choice: choiceStub as never,
    agentDir,
    roleConfig: namedEnv,
    cwd: f.root,
    secrets: () => [],
    resolveCoordinatorModel: () => coordinatorModel(namedWorkflows.store),
  });
  vi.spyOn(
    conversations as unknown as {
      run: (live: { execution: { model: ModelSelector } }) => Promise<unknown>;
    },
    "run",
  ).mockImplementation(async (live) => {
    dispatched.push(live.execution.model);
    return { status: "completed", outcome: "completed" };
  });
  // Set conversation model to `second`, and coordinator role to `first`.
  const chosen = contexts.choose(
    { id: convId, cwd: f.root },
    convCatalog.version,
    second,
    false,
  );
  await bench.command(
    {
      kind: "workflow-role-save",
      commandId: randomUUID(),
      epoch: f.epoch,
      role: "coordinator",
      expected: null,
      choice: first,
    },
    f.caller,
  );
  // Cadence mode turn (with control, non-reply) dispatches with `first` (coordinator override).
  conversations.send(
    {
      kind: "send",
      commandId: randomUUID(),
      conversationId: convId,
      head: null,
      text: "design this",
      model: chosen.version,
    },
    { instructions: "coordinator instructions", accept: () => {} } as never,
  );
  await new Promise((r) => setImmediate(r));
  expect(dispatched).toHaveLength(1);
  expect(dispatched[0]).toMatchObject(first);
  // Conversation context model stays `second`, never overwritten by coordinator override.
  expect(
    contexts.records.read({ id: convId, cwd: f.root }).context.model,
  ).toEqual(second);
  // Ordinary turn (no control) uses conversation model `second`, unaffected by coordinator role.
  const convIdOrdinary = randomUUID();
  const cOrd = contexts.choose(
    { id: convIdOrdinary, cwd: f.root },
    contexts.catalog({ id: convIdOrdinary, cwd: f.root }).version,
    second,
    false,
  );
  conversations.send({
    kind: "send",
    commandId: randomUUID(),
    conversationId: convIdOrdinary,
    head: null,
    text: "ordinary chat",
    model: cOrd.version,
  });
  await new Promise((r) => setImmediate(r));
  expect(dispatched).toHaveLength(2);
  expect(dispatched[1]).toMatchObject(second);
  // Unavailable coordinator binding explicitly refuses with auth-unavailable (never falls back).
  const unavailable = {
    provider: "missing",
    model: "gone",
    api: "openai-completions",
    thinking: "high" as const,
  };
  CadencePreferences.forConfig(namedEnv).saveRole(
    "coordinator",
    first,
    unavailable,
  );
  const convId2 = randomUUID();
  const c2 = contexts.choose(
    { id: convId2, cwd: f.root },
    contexts.catalog({ id: convId2, cwd: f.root }).version,
    second,
    false,
  );
  expect(() =>
    conversations.send(
      {
        kind: "send",
        commandId: randomUUID(),
        conversationId: convId2,
        head: null,
        text: "design again",
        model: c2.version,
      },
      { instructions: "coordinator instructions", accept: () => {} } as never,
    ),
  ).toThrow("auth-unavailable");
});
