import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ChoiceVersion } from "../src/service/contracts/models.ts";
import { decodeWorkbenchResult } from "../src/service/contracts/workbench.ts";
import type { WorkflowRequest } from "../src/service/contracts/workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { hash } from "../src/service/private-files.ts";
import { UnacceptedConversationCommand } from "../src/service/workbench-send-refusal.ts";
import {
  UnacceptedWorkflowCommand,
  Workflows,
} from "../src/service/workflows.ts";
import { canonicalJson } from "../src/worker-public.ts";
import * as workspace from "../src/workspace.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";
import { plan, recordedPlan } from "./helpers/workflow-plan.ts";

/** Admission only: the checkout gate never opens, so nothing runs. */
function owner(scoped = false) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-admission-"));
  const root = join(dir, "project");
  mkdirSync(root, { mode: 0o700 });
  const coordination = new ServiceCoordination(root, join(dir, "state"));
  coordination.files.directory(coordination.directory, true);
  const epoch = randomUUID(),
    sourceSelectionId = randomUUID();
  const version = {
    epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
  };
  const host = {
    state: "idle" as string,
    lease: { assert() {}, registration: { epoch } },
    quarantine() {
      host.state = "quarantined";
    },
    trackConversation() {},
  };
  let runtime = fixtureRuntime();
  /** Settles only when its run is stopped: admitted work stays live. */
  const parked = (signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      if (signal.aborted) reject(Error("stale"));
      else
        signal.addEventListener("abort", () => reject(Error("stale")), {
          once: true,
        });
    });
  const models = {
    workerSettings: vi.fn(() => structuredClone(runtime)),
    assertCurrent() {},
    // Research holds no checkout: its worker waits here instead.
    prepareTracked: (input: { signal: AbortSignal }) => ({
      result: parked(input.signal),
      settled: Promise.resolve(),
    }),
  };
  const workflows = new Workflows({
    coordination,
    ...(scoped
      ? {
          contexts: {
            capture: (version: ChoiceVersion) => ({
              version,
              cwd: root,
              checkoutRoot: root,
              model: {
                sourceSelectionId,
                provider: "fixture",
                model: "fixed",
                api: "openai-completions",
                thinking: "off",
              },
            }),
          },
        }
      : {}),
    owner: host,
    models,
    choice: {
      snapshot: () => ({
        version,
        selected: {
          sourceSelectionId,
          provider: "fixture",
          model: "fixed",
          api: "openai-completions",
          thinking: "off",
        },
      }),
    },
    gate: {
      // The checkout never frees; cancellation settles only this original.
      acquire: (_checkout: string, _id: string, signal: AbortSignal) =>
        parked(signal),
    },
    cwd: root,
    secrets: () => [],
  } as unknown as ConstructorParameters<typeof Workflows>[0]);
  const research = (goal = "Inspect"): WorkflowRequest => ({
    action: "research",
    goal,
    questions: ["Read files"],
    model: version,
  });
  return {
    workflows,
    host,
    epoch,
    version,
    research,
    coordination,
    models,
    setRuntime: (next: typeof runtime) => {
      runtime = next;
    },
  };
}
it("execution checks resolve a shared checkout/cwd once but still validate an independent conversation directory", () => {
  const { workflows, coordination } = owner();
  const root = coordination.store.root;
  execFileSync("git", ["init", "-q"], { cwd: root });
  const cwd = join(root, "scoped");
  mkdirSync(cwd);
  const check = workflows.store as unknown as {
    assertRunning(live: {
      abort: AbortController;
      execution: { cwd: string };
    }): void;
  };
  const resolved = vi.spyOn(workspace, "resolveWorkspace");
  const abort = new AbortController();
  try {
    check.assertRunning({ abort, execution: { cwd: root } });
    expect(resolved.mock.calls).toEqual([[root]]);
    resolved.mockClear();
    check.assertRunning({ abort, execution: { cwd } });
    expect(resolved.mock.calls).toEqual([[root], [cwd]]);
    renameSync(cwd, join(root, "removed-scope"));
    expect(() => check.assertRunning({ abort, execution: { cwd } })).toThrow();
  } finally {
    resolved.mockRestore();
  }
});

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw Error("not refused");
};

it("native workflow refusals are definite only without any prior record, admission or quarantine", () => {
  const { workflows, host, epoch, version, research } = owner();
  const definite = { definite: true };
  // A stale epoch before any record of the identity: provably no effect.
  const stale = refusal(() =>
    workflows.command(
      randomUUID(),
      randomUUID(),
      { action: "propose", plan: plan(), model: version },
      definite,
    ),
  );
  expect(stale).toBeInstanceOf(UnacceptedWorkflowCommand);
  expect(stale).toMatchObject({ code: "stale" });
  // The same refusal for a caller that already recorded evidence stays ordinary.
  const ordinary = refusal(() =>
    workflows.command(randomUUID(), randomUUID(), research()),
  );
  expect(ordinary).not.toBeInstanceOf(UnacceptedConversationCommand);
  // Admission is not counted: every run is accepted, however many are live.
  const admitted = Array.from({ length: 24 }, () => randomUUID());
  for (const id of admitted)
    expect(workflows.command(id, epoch, research(), definite)).toMatchObject({
      kind: "workflow",
    });
  const roster = workflows.activeRuns();
  expect(roster.runs.map((run) => run.id).sort()).toEqual([...admitted].sort());
  // The roster stays complete by staying small: identity and state only.
  expect(Object.keys(roster.runs[0]).sort()).toEqual([
    "diagnostics",
    "epoch",
    "execution",
    "goal",
    "humanReviewed",
    "id",
    "mergedCommit",
    "notice",
    "phase",
    "status",
    "steps",
  ]);
  expect(decodeWorkbenchResult(JSON.parse(JSON.stringify(roster)))).toEqual({
    ...roster,
    links: [],
  });
  // A retried identity with a different request observes its original record.
  const changed = refusal(() =>
    workflows.command(admitted[0], epoch, research("Different"), definite),
  );
  expect(changed).toMatchObject({ code: "conflict" });
  expect(changed).not.toBeInstanceOf(UnacceptedConversationCommand);
  // A quarantined owner never reports a refusal as definitely without effect.
  host.state = "quarantined";
  const quarantined = refusal(() =>
    workflows.command(randomUUID(), epoch, research(), definite),
  );
  expect(quarantined).toMatchObject({ code: "quarantine" });
  expect(quarantined).not.toBeInstanceOf(UnacceptedConversationCommand);
  // Cancel stays available while quarantined.
  expect(
    workflows.command(
      randomUUID(),
      epoch,
      { action: "cancel", runId: admitted[1] },
      definite,
    ),
  ).toMatchObject({ kind: "workflow" });
});

it("different conversations admit independent workflows while the same conversation keeps its grant on refusal", async () => {
  const { workflows, epoch, version, coordination } = owner(true);
  const approve = (conversationId: string) => {
    const direct = plan();
    direct.delivery = "working-copy";
    const proposed = workflows.command(randomUUID(), epoch, {
      action: "propose",
      plan: direct,
      model: {
        ...version,
        conversation: { id: conversationId, cwd: coordination.store.root },
      },
    });
    if (proposed.kind !== "workflow" || proposed.response.type !== "proposal")
      throw Error("proposal");
    const p = proposed.response.proposal;
    const prepared = workflows.command(randomUUID(), epoch, {
      action: "prepare",
      proposalId: p.id,
      digest: p.digest,
    });
    if (prepared.kind !== "workflow" || prepared.response.type !== "grant")
      throw Error("grant");
    return {
      action: "execute",
      proposalId: p.id,
      digest: p.digest,
      grant: prepared.response.grant,
    } satisfies WorkflowRequest;
  };
  const a = randomUUID(),
    b = randomUUID();
  const first = approve(a),
    second = approve(b),
    duplicate = approve(a);
  const runA = randomUUID(),
    runB = randomUUID();
  workflows.command(runA, epoch, first);
  workflows.command(runB, epoch, second);
  expect(workflows.activeRuns().runs).toHaveLength(2);
  const refused = refusal(() =>
    workflows.command(randomUUID(), epoch, duplicate, { definite: true }),
  );
  expect(refused).toMatchObject({ code: "conflict" });
  expect(refused).toBeInstanceOf(UnacceptedWorkflowCommand);
  workflows.command(randomUUID(), epoch, { action: "cancel", runId: runA });
  await workflows.join(runA);
  const next = randomUUID();
  expect(workflows.command(next, epoch, duplicate)).toMatchObject({
    response: { type: "run" },
  });
  for (const runId of [runB, next]) {
    workflows.command(randomUUID(), epoch, { action: "cancel", runId });
    await workflows.join(runId);
  }
});

it("preserves a prior implicit preserve agreement without granting its changed execution semantics", () => {
  const { workflows, epoch, version, coordination } = owner();
  const p = {
    ...plan(),
    delivery: "working-copy" as const,
    acceptanceKind: "preserve" as const,
    baselineChecks: [{ name: "old", command: "true" }],
  };
  const r = workflows.command(randomUUID(), epoch, {
    action: "propose",
    plan: p,
    model: version,
  });
  if (r.kind !== "workflow" || r.response.type !== "proposal")
    throw Error("proposal");
  const current = r.response.proposal;
  const saved = {
    ...current,
    id: randomUUID(),
    digest: hash(canonicalJson(current.plan)),
  };
  coordination.files.create(
    join(
      coordination.directory,
      "workflows-v1",
      "proposals",
      `${saved.id}.json`,
    ),
    canonicalJson(saved, 384 * 1024),
    384 * 1024,
  );
  expect(workflows.proposal(saved.id)).toEqual(saved);
  expect(() => workflows.revalidate(randomUUID(), saved, version)).toThrow();
  expect(() =>
    workflows.command(randomUUID(), epoch, {
      action: "prepare",
      proposalId: saved.id,
      digest: saved.digest,
    }),
  ).toThrow();
  expect(workflows.activeRuns().runs).toEqual([]);
});

it("even a matching archived digest cannot be rebound, prepared or executed", () => {
  const { workflows, epoch, version, coordination } = owner();
  const original = { ...plan(), delivery: "working-copy" as const };
  const result = workflows.command(randomUUID(), epoch, {
    action: "propose",
    plan: original,
    model: version,
  });
  if (result.kind !== "workflow" || result.response.type !== "proposal")
    throw Error("proposal");
  const current = result.response.proposal;
  expect(current.display).not.toHaveProperty("baseCommit");
  const directory = join(coordination.directory, "workflows-v1", "proposals");
  const prior = { ...original, version: 7, tasks: [] };
  const saved = {
    ...current,
    id: randomUUID(),
    plan: prior,
    digest: hash(canonicalJson(prior)),
  };
  coordination.files.create(
    join(directory, `${saved.id}.json`),
    canonicalJson(saved, 384 * 1024),
    384 * 1024,
  );
  const stored = workflows.proposal(saved.id);
  expect(stored).toEqual(saved);
  const before = readdirSync(directory);
  expect(
    refusal(() => workflows.revalidate(randomUUID(), stored, version)),
  ).toMatchObject({
    code: "invalid",
    detail: expect.stringContaining("read-only"),
  });
  for (const req of [
    { action: "prepare" },
    { action: "execute", grant: randomUUID() },
  ] as const) {
    const error = refusal(() =>
      workflows.command(
        randomUUID(),
        epoch,
        { ...req, proposalId: saved.id, digest: saved.digest },
        { definite: true },
      ),
    );
    expect(error).toMatchObject({
      code: "invalid",
      detail: expect.stringContaining("read-only"),
    });
  }
  expect(workflows.activeRuns().runs).toEqual([]);
  expect(readdirSync(directory)).toEqual(before);
  expect(workflows.proposal(saved.id)).toEqual(saved);
});

it("a refused native execute leaves its grant usable; retained non-conforming proposals refuse cleanly", {
  tags: ["slow"],
}, async () => {
  const { workflows, epoch, version, research, coordination } = owner();
  const definite = { definite: true };
  const direct = plan();
  direct.delivery = "working-copy";
  const proposed = workflows.command(
    randomUUID(),
    epoch,
    { action: "propose", plan: direct, model: version },
    definite,
  );
  if (proposed.kind !== "workflow" || proposed.response.type !== "proposal")
    throw Error("proposal");
  const p = proposed.response.proposal;
  const prepared = workflows.command(
    randomUUID(),
    epoch,
    { action: "prepare", proposalId: p.id, digest: p.digest },
    definite,
  );
  if (prepared.kind !== "workflow" || prepared.response.type !== "grant")
    throw Error("grant");
  const busy = Array.from({ length: 8 }, () => randomUUID());
  for (const id of busy) workflows.command(id, epoch, research(), definite);
  const execute: WorkflowRequest = {
    action: "execute",
    proposalId: p.id,
    digest: p.digest,
    grant: prepared.response.grant,
  };
  // A refusal before admission (here a wrong digest) leaves the grant usable.
  const refused = refusal(() =>
    workflows.command(
      randomUUID(),
      epoch,
      { ...execute, digest: "0".repeat(64) },
      definite,
    ),
  );
  expect(refused).toBeInstanceOf(UnacceptedWorkflowCommand);
  expect(refused).toMatchObject({ code: "stale" });
  workflows.command(randomUUID(), epoch, { action: "cancel", runId: busy[0] });
  await workflows.join(busy[0]);
  // Live runs never refuse another one.
  const admitted = workflows.command(randomUUID(), epoch, execute, definite);
  expect(admitted).toMatchObject({
    kind: "workflow",
    response: { type: "run" },
  });
  // A retained 2.0.21 proposal with a 49-character task ID still reads, but
  // cannot be prepared under the current rules.
  const old = { ...structuredClone(p), id: randomUUID(), plan: recordedPlan() };
  old.plan.tasks[0].id = `a${"b".repeat(48)}`;
  coordination.files.create(
    join(coordination.directory, "workflows-v1", "proposals", `${old.id}.json`),
    canonicalJson(old, 384 * 1024),
    384 * 1024,
  );
  expect(workflows.proposal(old.id).plan).toEqual(old.plan);
  const outdated = refusal(() =>
    workflows.command(
      randomUUID(),
      epoch,
      { action: "prepare", proposalId: old.id, digest: old.digest },
      definite,
    ),
  );
  expect(outdated).toBeInstanceOf(UnacceptedWorkflowCommand);
  expect(outdated).toMatchObject({ code: "invalid" });
  expect((outdated as UnacceptedWorkflowCommand).detail).toContain("read-only");
});

it("consent recording runs once at admission, before grant consumption and accepted work, never for a receipt", async () => {
  const f = owner();
  const published = f.workflows.command(randomUUID(), f.epoch, {
    action: "propose",
    plan: { ...plan(), delivery: "working-copy" },
    model: f.version,
  });
  if (published.kind !== "workflow" || published.response.type !== "proposal")
    throw Error("proposal");
  const p = published.response.proposal;
  const prepared = f.workflows.command(randomUUID(), f.epoch, {
    action: "prepare",
    proposalId: p.id,
    digest: p.digest,
  });
  if (prepared.kind !== "workflow" || prepared.response.type !== "grant")
    throw Error("grant");
  const execute: WorkflowRequest = {
    action: "execute",
    proposalId: p.id,
    digest: p.digest,
    grant: prepared.response.grant,
  };
  const beforeAdmission = vi.fn<() => void>(() => {
    throw Error("recording failed");
  });
  expect(() =>
    f.workflows.command(randomUUID(), f.epoch, execute, { beforeAdmission }),
  ).toThrow("recording failed");
  expect(f.workflows.activeRuns().runs).toEqual([]);
  const id = randomUUID();
  beforeAdmission.mockImplementation(() => {
    expect(f.workflows.activeRuns().runs).toEqual([]);
    expect(
      f.coordination.files.directory(
        join(f.coordination.directory, "workflows-v1", "runs", id),
      ),
    ).toBe(false);
  });
  try {
    const accepted = f.workflows.command(id, f.epoch, execute, {
      beforeAdmission,
    });
    expect(accepted).toMatchObject({
      kind: "workflow",
      response: { type: "run" },
    });
    expect(
      f.workflows.command(id, f.epoch, execute, { beforeAdmission }),
    ).toEqual(accepted);
    expect(beforeAdmission).toHaveBeenCalledTimes(2); // failed recorder, then one admission
  } finally {
    f.workflows.command(randomUUID(), f.epoch, { action: "cancel", runId: id });
    await f.workflows.join(id);
  }
});

it("approval binds Pi preferences; a changed tool/settings snapshot needs fresh confirmation", () => {
  const f = owner();
  const p = f.workflows.command(randomUUID(), f.epoch, {
    action: "propose",
    plan: { ...plan(), delivery: "working-copy" },
    model: f.version,
  });
  if (p.kind !== "workflow" || p.response.type !== "proposal")
    throw Error("proposal");
  const proposal = p.response.proposal;
  expect(proposal.display?.runtime).toContain("Pi runtime:");
  const prepared = f.workflows.command(randomUUID(), f.epoch, {
    action: "prepare",
    proposalId: proposal.id,
    digest: proposal.digest,
  });
  if (prepared.kind !== "workflow" || prepared.response.type !== "grant")
    throw Error("grant");
  const grant = prepared.response.grant;
  // Above the unattended floor, so the worker's effective settings change.
  f.setRuntime(fixtureRuntime({ retry: { maxRetries: 40 } }));
  const id = randomUUID();
  expect(() =>
    f.workflows.command(
      id,
      f.epoch,
      {
        action: "execute",
        proposalId: proposal.id,
        digest: proposal.digest,
        grant,
      },
      { definite: true },
    ),
  ).toThrow("stale");
  expect(f.workflows.activeRuns().runs).toEqual([]);
  expect(
    f.coordination.files.directory(
      join(f.coordination.directory, "workflows-v1", "runs", id),
    ),
  ).toBe(false);
  expect(f.workflows.proposal(proposal.id)).toEqual(proposal);
});
it("queued admission retains its Pi snapshot rather than consulting later preferences", async () => {
  const f = owner();
  const id = randomUUID();
  f.workflows.command(id, f.epoch, f.research());
  const live = f.workflows.store.active.get(id);
  const original = canonicalJson(live?.runtime);
  f.setRuntime(
    fixtureRuntime({ defaultTools: ["read"], compaction: { enabled: false } }),
  );
  expect(canonicalJson(live?.runtime)).toBe(original);
  expect(f.models.workerSettings).toHaveBeenCalledOnce();
  f.workflows.command(randomUUID(), f.epoch, { action: "cancel", runId: id });
  await f.workflows.join(id);
});

it("the fixed runtime policy is displayed and approval-bound, without allocating during publication or preparation", () => {
  const f = owner();
  const before = readdirSync(f.coordination.stateHome);
  const response = f.workflows.command(randomUUID(), f.epoch, {
    action: "propose",
    plan: { ...plan(), delivery: "working-copy" },
    model: f.version,
  });
  if (response.kind !== "workflow" || response.response.type !== "proposal")
    throw Error("proposal");
  const p = response.response.proposal;
  expect(p.display?.runtime).toContain(
    "Cadence creates private temporary directories",
  );
  expect(p.display?.runtime).toContain("cadence-tmp-v1");
  expect(p.display?.runtime).toContain("never falls back");
  expect(
    f.workflows.command(randomUUID(), f.epoch, {
      action: "prepare",
      proposalId: p.id,
      digest: p.digest,
    }),
  ).toMatchObject({ response: { type: "grant" } });
  expect(readdirSync(f.coordination.stateHome)).toEqual(before);
  // A readable old proposal cannot silently acquire the new resource authority.
  const old = structuredClone(p);
  old.id = randomUUID();
  old.display!.runtime = old.display!.runtime!.split("\nService runtime:")[0];
  f.coordination.files.create(
    join(
      f.coordination.directory,
      "workflows-v1",
      "proposals",
      `${old.id}.json`,
    ),
    canonicalJson(old, 384 * 1024),
    384 * 1024,
  );
  expect(f.workflows.proposal(old.id)).toEqual(old);
  expect(() =>
    f.workflows.command(
      randomUUID(),
      f.epoch,
      { action: "prepare", proposalId: old.id, digest: old.digest },
      { definite: true },
    ),
  ).toThrow("stale");
  expect(f.workflows.activeRuns().runs).toEqual([]);
  expect(readdirSync(f.coordination.stateHome)).toEqual(before);
});
