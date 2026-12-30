/** Delivery agreement, managed links and post-approval route planning
 * and deterministic planning gates with controlled worker ports. */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ChoiceVersion } from "../src/service/contracts/models.ts";
import type { WorkflowPlan } from "../src/service/contracts/workflow.ts";
import {
  isHistoricalTestFirst,
  readableWorkflowPlan,
  scopeEncodedBytes,
  WORKFLOW_LIMITS,
} from "../src/service/contracts/workflow.ts";
import { deriveDeliveryRunId } from "../src/service/private-files.ts";
import { Workflows } from "../src/service/workflows.ts";
import { sanitizeText } from "../src/worker-redaction.ts";
import { deliveryFixture } from "./helpers/delivery-fixture.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";
import { plan } from "./helpers/workflow-plan.ts";

afterEach(() => vi.restoreAllMocks());

function planningFixture(
  options: {
    ignoreFile?: string;
    createNodeModules?: boolean;
    createWebNodeModules?: boolean;
    secrets?: string[];
  } = {},
) {
  const f = deliveryFixture();
  f.git("config", "user.name", "Fixture");
  f.git("config", "user.email", "fixture@example.invalid");
  if (options.ignoreFile !== undefined) {
    writeFileSync(join(f.root, ".gitignore"), options.ignoreFile);
    f.git("add", ".gitignore");
    f.git("commit", "-qm", "add gitignore");
  }
  if (options.createNodeModules) {
    mkdirSync(join(f.root, "node_modules", "dep"), { recursive: true });
    writeFileSync(
      join(f.root, "node_modules", "dep", "index.js"),
      "export {};\n",
    );
  }
  if (options.createWebNodeModules) {
    mkdirSync(join(f.root, "web", "node_modules", "dep"), { recursive: true });
    writeFileSync(
      join(f.root, "web", "node_modules", "dep", "index.js"),
      "export {};\n",
    );
  }
  const lease = f.c.acquire({
    schema: "cadence-service-owner-config/1",
    endpoint: "http://127.0.0.1:31418",
    policyIdentity: "a".repeat(64),
  });
  const epoch = lease.registration.epoch;
  const version: ChoiceVersion = {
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
      model: "fixed",
      api: "openai-completions" as const,
      thinking: "off" as const,
    },
  };
  const workflows = new Workflows({
    cwd: f.root,
    coordination: f.c,
    owner: {
      lease,
      state: "idle",
      quarantine() {},
      trackConversation() {},
      trackConversationProcess() {},
    },
    contexts: { capture: () => execution },
    models: {
      workerSettings: () => fixtureRuntime(),
      assertCurrent() {},
    },
    secrets: () => options.secrets ?? [],
  } as unknown as ConstructorParameters<typeof Workflows>[0]);
  vi.spyOn(workflows, "execute").mockResolvedValue(undefined as never);
  const deliver = (p: WorkflowPlan) => {
    const id = randomUUID();
    const r = workflows.command(id, epoch, {
      action: "deliver",
      plan: p,
      model: version,
    });
    if (r.kind !== "workflow" || r.response.type !== "run") throw Error("run");
    workflows.store.active.delete(id);
    return workflows.proposal(id);
  };
  return {
    ...f,
    workflows,
    deliver,
    lease,
    epoch,
    version,
    execution,
    close: () => {
      f.delivery.finish();
      lease.release();
    },
  };
}

it.skipIf(process.platform === "win32")(
  "names a malformed command before publishing without executing valid commands",
  () => {
    const f = planningFixture();
    try {
      const propose = (command: string) =>
        f.deliver({ ...plan(), checks: [{ name: "gate", command }] });
      const marker = join(f.root, "unapproved");
      const command = 'echo "$(touch unapproved)"';
      expect(() => propose(command + " '")).toThrow(
        expect.objectContaining({
          code: "invalid",
          detail: expect.stringContaining("checks[0].command"),
        }),
      );
      expect(() => propose(command)).not.toThrow();
      expect(existsSync(marker)).toBe(false);
    } finally {
      f.close();
    }
  },
);

it("the owner refuses swapped Send identities and binds image permission into idempotency", () => {
  const f = planningFixture();
  try {
    const sendId = randomUUID();
    const runId = deriveDeliveryRunId(sendId);
    const imageModel = {
      provider: "codex",
      model: "art",
      api: "openai-images",
    };
    const request = {
      action: "deliver" as const,
      plan: plan(),
      model: f.version,
      imageGrant: { sendId, imageModel },
    };
    expect(() => f.workflows.command(randomUUID(), f.epoch, request)).toThrow(
      "forbidden",
    );
    expect(() => f.deliver({ ...plan(), imageModel })).toThrow("imageModel");
    f.workflows.command(runId, f.epoch, request);
    f.workflows.store.active.delete(runId);
    expect(f.workflows.proposal(runId).plan.imageModel).toEqual(imageModel);
    const { imageGrant: _grant, ...withoutGrant } = request;
    expect(() => f.workflows.command(runId, f.epoch, withoutGrant)).toThrow(
      "conflict",
    );
    expect(() =>
      f.workflows.command(runId, f.epoch, {
        ...request,
        imageGrant: { sendId, imageModel: { ...imageModel, model: "other" } },
      }),
    ).toThrow("conflict");
  } finally {
    f.close();
  }
});

it("publishProposal auto-discovers ignored node_modules when links is omitted, disables on [], skips when installs=true, and binds into digest", () => {
  const f = planningFixture({
    ignoreFile: "node_modules/\nweb/node_modules/\n",
    createNodeModules: true,
    createWebNodeModules: true,
  });
  try {
    const omitLinks = (): WorkflowPlan => {
      const p = plan();
      delete p.links;
      return p;
    };
    const propose = (p: WorkflowPlan) => f.deliver(p);

    // Omitted links + local-merge + !installs -> auto-discovers both node_modules.
    expect(() =>
      propose({
        ...plan(),
        checks: [
          { name: "escaped", command: "cd '" + f.root + "' && touch escaped" },
        ],
      }),
    ).toThrow();
    const auto = propose(omitLinks());
    expect(auto.plan.links).toEqual([
      { path: "node_modules", placement: "worktree" },
      { path: "web/node_modules", placement: "worktree" },
    ]);

    // Explicit links: [] disables auto-discovery and changes proposal.digest.
    const disabled = propose({ ...plan(), links: [] });
    expect(disabled.plan.links).toEqual([]);
    expect(disabled.digest).not.toBe(auto.digest);

    // policy.installs: true skips auto-discovery to protect target node_modules.
    const withInstalls = propose({
      ...omitLinks(),
      policy: { installs: true },
    });
    expect(withInstalls.plan.links).toEqual([]);

    // working-copy skips auto-discovery.
    const direct = propose({ ...omitLinks(), delivery: "working-copy" });
    expect(direct.plan.links).toEqual([]);

    // Unknown investigation UUID is refused at deliver.
    expect(() =>
      propose({ ...omitLinks(), investigations: [randomUUID()] }),
    ).toThrow(/invalid-plan|invalid/i);
  } finally {
    f.close();
  }
});

it("pins project checks with the agreement, never discovers new commands on revalidation", () => {
  const f = planningFixture();
  try {
    const file = join(f.root, ".cadence", "config.json");
    mkdirSync(join(f.root, ".cadence"), { recursive: true });
    const check = {
      name: "project-gate",
      command: "node --version",
      tier: "heavy",
    };
    writeFileSync(file, JSON.stringify({ checks: [check] }));
    const propose = () => f.deliver({ ...plan(), delivery: "working-copy" });
    const original = propose();
    expect(original.plan.checks[0]).toMatchObject(check);
    expect(original.plan.checks.length).toBe(plan().checks.length + 1);
    writeFileSync(file, "{bad");
    expect(() => propose()).toThrow(
      expect.objectContaining({
        detail: expect.stringContaining(".cadence/config.json"),
      }),
    );
  } finally {
    f.close();
  }
});

it("checks acceptance feasibility after project binding, before issuing the proposal", () => {
  const f = planningFixture();
  try {
    const publish = (p: WorkflowPlan) => f.deliver(p);
    const heavy = {
      name: "suite",
      command: "node --test",
      tier: "heavy" as const,
    };
    const behavior = { ...plan(), checks: [heavy] };
    const admitted = publish(behavior).plan;
    expect(admitted.checks).toEqual([heavy]);
    expect(isHistoricalTestFirst(admitted)).toBe(false);
    expect(admitted).not.toHaveProperty("verificationMode");
    const mixed = {
      ...plan(),
      outcomes: (["behavior", "preserve"] as const).map((kind) => ({
        kind,
        result: kind,
        conditions: [],
      })),
    };
    expect(() => publish(mixed)).toThrow(
      expect.objectContaining({
        detail: expect.stringContaining("baselineChecks:"),
      }),
    );
    expect(() => publish({ ...mixed, baselineChecks: [heavy] })).not.toThrow();
    expect(() =>
      publish({ ...behavior, acceptanceKind: "command" }),
    ).not.toThrow();
    mkdirSync(join(f.root, ".cadence"), { recursive: true });
    const path = join(f.root, ".cadence", "config.json");
    const config = {
      testFile: ["node", "--test", "{file}"],
      runnerInputs: ["tools/fixture.ini"],
    };
    writeFileSync(path, JSON.stringify(config));
    const p = publish(behavior);
    expect(p.plan.runnerInputs).toEqual(config.runnerInputs);
    expect(readableWorkflowPlan(p.plan)).toContain("tools/fixture.ini");
    expect(() => publish({ ...behavior, runnerInputs: [] })).toThrow(
      expect.objectContaining({
        detail: expect.stringContaining("runnerInputs"),
      }),
    );
    writeFileSync(
      path,
      JSON.stringify({ ...config, runnerInputs: ["../bad"] }),
    );
    expect(() => publish(behavior)).toThrow();
  } finally {
    f.close();
  }
});

it("binds owner-only test argv before approval and preserves it when the declaration changes", () => {
  const f = planningFixture();
  try {
    const file = join(f.root, ".cadence", "config.json");
    mkdirSync(join(f.root, ".cadence"), { recursive: true });
    const testFile = ["python3", "{file}"];
    writeFileSync(file, JSON.stringify({ testFile }));
    const propose = () => f.deliver({ ...plan(), delivery: "working-copy" });
    const prior = propose();
    expect(prior.plan.testFile).toEqual(testFile);
    expect(readableWorkflowPlan(prior.plan)).toContain(
      JSON.stringify(testFile),
    );
    writeFileSync(file, JSON.stringify({ testFile: ["node", "{file}"] }));
    expect(propose().digest).not.toBe(prior.digest);
    const testFiles = ["node", "adapter.mjs", "{report}", "--", "{files}"];
    writeFileSync(file, JSON.stringify({ testFile, testFiles }));
    const batch = propose();
    expect(batch.digest).not.toBe(prior.digest);
    expect(batch.plan.testFiles).toEqual(testFiles);
    expect(batch.plan.testFile).toBeUndefined();
    expect(readableWorkflowPlan(batch.plan)).toContain(
      JSON.stringify(testFiles),
    );
    writeFileSync(file, JSON.stringify({ testFile: ["node", "{arbitrary}"] }));
    expect(propose).toThrow();
  } finally {
    f.close();
  }
});
it("an agreement that leaves build out is bound to the repository's own declaration; [] declares none, and a declaration that cannot be used is refused by name", () => {
  const f = planningFixture();
  try {
    const omitBuild = (): WorkflowPlan => {
      const p = plan();
      delete p.build;
      return p;
    };
    const propose = (p: WorkflowPlan) => f.deliver(p);
    // A repository that declares nothing has no build steps.
    expect(propose(omitBuild()).plan.build).toEqual([]);

    const declare = (body: unknown) => {
      mkdirSync(join(f.root, ".cadence"), { recursive: true });
      writeFileSync(
        join(f.root, ".cadence/derived.json"),
        typeof body === "string" ? body : JSON.stringify(body),
      );
    };
    const build = [
      { name: "bundle", command: "make dist", outputs: ["dist", "gen.ts"] },
      { name: "pins", command: "make pins", refreshes: ["pins.json"] },
    ];
    declare({ build });
    const bound = propose(omitBuild());
    expect(bound.plan.build).toEqual([
      { name: "bundle", command: "make dist", outputs: ["dist", "gen.ts"] },
      {
        name: "pins",
        command: "make pins",
        outputs: [],
        refreshes: ["pins.json"],
      },
    ]);
    // Shown with the rest of the agreement.
    expect(readableWorkflowPlan(bound.plan)).toContain(
      "bundle: make dist (no timeout) -> outputs: dist, gen.ts\npins: make pins (no timeout) -> refreshes: pins.json",
    );
    // Accidental empty build: [] is refused when valid .cadence/derived.json declares builds;
    // explicit replacement builds are allowed, and invalid declarations can still be bypassed via [].
    expect(() => propose({ ...plan(), build: [] })).toThrow(
      expect.objectContaining({
        code: "invalid",
        detail: expect.stringContaining(".cadence/derived.json"),
      }),
    );
    const own = [{ name: "mine", command: "make mine", outputs: ["out"] }];
    expect(propose({ ...plan(), build: own }).plan.build).toEqual(own);
    // Once the repo declares none, [] is accepted.
    declare({ build: [] });
    expect(propose({ ...plan(), build: [] }).plan.build).toEqual([]);

    for (const [body, said] of [
      ["{ not json", ".cadence/derived.json: is not JSON"],
      [
        { build, checks: [] },
        '.cadence/derived.json: is an object with one field, "build"',
      ],
      [
        { build: [{ name: "x", command: "make x" }] },
        ".cadence/derived.json: build[0].outputs: needs at least one declared repository-relative path here or in refreshes",
      ],
      [
        { build: [{ name: "x", command: "make x", outputs: ["../out"] }] },
        ".cadence/derived.json: build[0].outputs[0]:",
      ],
      [
        {
          build: [
            {
              name: "x",
              command: "make x",
              outputs: ["dist"],
              refreshes: ["dist/pins.json"],
            },
          ],
        },
        '.cadence/derived.json: build[0].refreshes: "dist/pins.json" is also under outputs',
      ],
    ] as const) {
      declare(body);
      expect(() => propose(omitBuild()), said).toThrow(
        expect.objectContaining({
          code: "invalid",
          detail: expect.stringContaining(said),
        }),
      );
      // The coordinator can still say what it means.
      expect(propose({ ...plan(), build: [] }).plan.build).toEqual([]);
    }
  } finally {
    f.close();
  }
});

it("refuses delivery when redacting a secret would alter executable agreement commands or terms", () => {
  const secret = "PROBE_CONFIDENTIAL_39b4c0";
  const f = planningFixture({ secrets: [secret] });
  try {
    const withSecretCheck = {
      ...plan(),
      outcomes: [{ result: "Create both", conditions: ["local only"] }],
      checks: [{ name: "gate", command: `test -s '${secret}'` }],
    };
    expect(() => f.deliver(withSecretCheck)).toThrow("forbidden");

    const { outcomes: _omitted, ...withoutOutcomes } = plan();
    const withSecretWithoutOutcomes = {
      ...withoutOutcomes,
      checks: [{ name: "gate", command: `test -s '${secret}'` }],
    };
    expect(() => f.deliver(withSecretWithoutOutcomes)).toThrow("forbidden");

    // Heuristic secret-like text in executable commands is also refused.
    const withBearerCheck = {
      ...plan(),
      checks: [
        { name: "gate", command: "curl -H 'Authorization: Bearer abc123'" },
      ],
    };
    expect(() => f.deliver(withBearerCheck)).toThrow("forbidden");

    // Real known secrets or URL credentials in prose/outcomes are refused.
    expect(() =>
      f.deliver({
        ...plan(),
        design: `Use ${secret} here`,
      }),
    ).toThrow("forbidden");
    expect(() =>
      f.deliver({
        ...plan(),
        design: "Connect to https://admin:pass@db.local/app",
      }),
    ).toThrow("forbidden");
    expect(() =>
      f.deliver({
        ...plan(),
        outcomes: [{ result: `Expose ${secret}`, conditions: [] }],
      }),
    ).toThrow("forbidden");

    // Ordinary TypeScript/API type annotations in technical prose & outcomes
    // are NOT false-positive rejected, while read-side agreement projection still redacts.
    const technicalProse = {
      ...plan(),
      goal: "Add token: string and password: string fields",
      design:
        "Add a token: string field, secret: string config and password: string validator.",
      outcomes: [
        {
          result: "Add token: string and secret: string to AuthSession",
          conditions: ["Validate password: string length"],
        },
      ],
    };
    const delivered = f.deliver(technicalProse);
    expect(delivered.plan.design).toContain("token: string");
    expect(delivered.plan.outcomes?.[0].result).toContain("token: string");
    const agreement = f.workflows.agreement(delivered.id);
    expect(agreement.kind).toBe("file");
    if (agreement.kind === "file") {
      expect(agreement.text).toContain("token: [redacted] field");
    }
  } finally {
    f.close();
  }
});

it.each(["Bearer", "Basic"] as const)(
  "unifies public redaction across admit ack, active roster, detail view, history, agreement, taskBranch, state.json and crash recovery for Authorization: %s prose",
  (scheme) => {
    const f = planningFixture();
    try {
      const marker = "fakemarker7092";
      const goal = `Document Authorization: ${scheme} ${marker} for a fixture`;
      const id = randomUUID();
      const ack = f.workflows.command(id, f.epoch, {
        action: "deliver",
        plan: { ...plan(), goal },
        model: f.version,
      });
      if (ack.kind !== "workflow" || ack.response.type !== "run")
        throw Error("ack");
      const roster = f.workflows.activeRuns();
      const detail = f.workflows.view(id);
      if (detail.kind !== "workflow" || detail.response.type !== "run")
        throw Error("detail");
      const history = f.workflows.history(null);
      if (history.kind !== "workflow-history") throw Error("history");
      const agreement = f.workflows.agreement(id);
      if (agreement.kind !== "file") throw Error("agreement");
      const expected = sanitizeText(goal);
      expect(expected.toLowerCase()).not.toContain(marker);
      expect(ack.response.run.goal).toBe(expected);
      expect(roster.runs.find((r) => r.id === id)?.goal).toBe(expected);
      expect(detail.response.run.goal).toBe(expected);
      expect(history.entries.find((e) => e.id === id)?.run?.goal).toBe(
        expected,
      );
      expect(agreement.text.toLowerCase()).not.toContain(marker);
      // local-merge taskBranch must be derived from the sanitized goal, never raw marker.
      for (const branch of [
        ack.response.run.delivery?.taskBranch,
        detail.response.run.delivery?.taskBranch,
        history.entries.find((e) => e.id === id)?.run?.delivery?.taskBranch,
      ]) {
        expect(branch).toBeTruthy();
        expect(branch!.toLowerCase()).not.toContain(marker);
      }
      const statePath = join(
        f.c.directory,
        "workflows-v1",
        "runs",
        id,
        "state.json",
      );
      const savedState = readFileSync(statePath, "utf8");
      expect(savedState.toLowerCase()).not.toContain(marker);
      // Bound proposal retains exact original prose for digest & idempotency.
      expect(f.workflows.proposal(id).plan.goal).toBe(goal);

      // Simulate crash between accepted.json and initial state.json write:
      // recover() must reconstruct state.json with the same redacted public goal.
      f.workflows.store.active.delete(id);
      rmSync(statePath);
      f.workflows.store.recover();
      const recovered = JSON.parse(readFileSync(statePath, "utf8")) as {
        status: string;
        goal: string;
      };
      expect(recovered.status).toBe("unknown");
      expect(recovered.goal).toBe(expected);
      expect(recovered.goal.toLowerCase()).not.toContain(marker);
    } finally {
      f.close();
    }
  },
);

it("fails cleanly without owner quarantine when working-copy observed scope exceeds scopeBytes", async () => {
  const f = deliveryFixture();
  f.git("config", "user.name", "Fixture");
  f.git("config", "user.email", "fixture@example.invalid");
  const lease = f.c.acquire({
    schema: "cadence-service-owner-config/1",
    endpoint: "http://127.0.0.1:31419",
    policyIdentity: "a".repeat(64),
  });
  const epoch = lease.registration.epoch;
  const version: ChoiceVersion = {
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
      model: "fixed",
      api: "openai-completions" as const,
      thinking: "off" as const,
    },
  };
  const owner = {
    lease,
    state: "idle" as "idle" | "quarantined",
    quarantines: 0,
    quarantine() {
      owner.quarantines++;
      owner.state = "quarantined";
    },
    trackConversation() {},
    trackConversationProcess() {},
  };
  const workflows = new Workflows({
    cwd: f.root,
    coordination: f.c,
    owner: owner as never,
    contexts: { capture: () => execution },
    models: {
      workerSettings: () => fixtureRuntime(),
      assertCurrent() {},
    },
    gate: {
      acquire: async () => ({ assertHeld() {}, release() {} }),
    },
    secrets: () => [],
  } as unknown as ConstructorParameters<typeof Workflows>[0]);
  // 150 valid 4-segment paths (~151 KiB JSON > WORKFLOW_LIMITS.scopeBytes 128 KiB, <= 1024 files).
  const seg = "a".repeat(250);
  const paths = Array.from(
    { length: 150 },
    (_, i) =>
      `${seg}/${seg}/${seg}/${"b".repeat(240)}${String(i).padStart(4, "0")}.txt`,
  );
  expect(paths.length).toBeLessThanOrEqual(WORKFLOW_LIMITS.scope);
  expect(scopeEncodedBytes(paths)).toBeGreaterThan(WORKFLOW_LIMITS.scopeBytes);
  try {
    const runner = (workflows as unknown as { runner: { worker: unknown } })
      .runner;
    vi.spyOn(
      runner as { worker(): Promise<unknown> },
      "worker",
    ).mockImplementation(async (...args: unknown[]) => {
      const checkpoint = args[9] as (
        text: string,
        secrets: readonly string[],
      ) => Promise<unknown>;
      mkdirSync(join(f.root, seg, seg, seg), { recursive: true });
      for (const rel of paths) {
        writeFileSync(join(f.root, rel), "created\n");
      }
      const reportText = JSON.stringify({
        status: "completed",
        summary: "Created many long-path files",
      });
      await checkpoint(reportText, []);
      return {
        result: {
          outcome: "completed",
          closed: true,
          exitCode: 0,
          text: "",
          output: "",
          durationMs: 1,
          truncated: false,
          signal: null,
        },
        step: {
          id: "engineer",
          kind: "implementation",
          status: "completed",
          text: "",
          truncated: false,
        },
        report: JSON.parse(reportText),
      };
    });
    const id = randomUUID();
    const ack = workflows.command(id, epoch, {
      action: "deliver",
      plan: {
        ...plan(),
        delivery: "working-copy",
        acceptanceKind: "command",
        checks: [{ name: "ok", command: "true" }],
      },
      model: version,
    });
    expect(ack.kind).toBe("workflow");
    await workflows.join(id);
    expect(owner.state).toBe("idle");
    expect(owner.quarantines).toBe(0);
    const view = workflows.view(id);
    if (view.kind !== "workflow" || view.response.type !== "run")
      throw Error("view");
    expect(view.response.run.status).toBe("failed");
    expect(view.response.run.phase).toBe("finished");
    expect(view.response.run.scope).toBeUndefined();
    expect(view.response.run.notice).toContain("exceeds delivery scope limit");
    expect(view.response.run.changedFilesTotal).toBe(paths.length);
    expect(existsSync(join(f.root, paths[0]))).toBe(true);
    expect(
      existsSync(
        join(f.c.directory, "workflows-v1", "runs", id, "report.json"),
      ),
    ).toBe(true);
  } finally {
    f.delivery.finish();
    lease.release();
  }
});
