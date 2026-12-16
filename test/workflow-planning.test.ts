/** Delivery agreement, managed links and post-approval route planning
 * and deterministic planning gates with controlled worker ports. */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ChoiceVersion } from "../src/service/contracts/models.ts";
import type { WorkflowPlan } from "../src/service/contracts/workflow.ts";
import { readableWorkflowPlan } from "../src/service/contracts/workflow.ts";
import { Workflows } from "../src/service/workflows.ts";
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
  return {
    ...f,
    workflows,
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
        f.workflows.command(randomUUID(), f.epoch, {
          action: "propose",
          model: f.version,
          plan: { ...plan(), checks: [{ name: "gate", command }] },
        });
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
    const propose = (p: WorkflowPlan) => {
      const r = f.workflows.command(randomUUID(), f.epoch, {
        action: "propose",
        plan: p,
        model: f.version,
      });
      if (r.kind !== "workflow" || r.response.type !== "proposal")
        throw Error("proposal");
      return r.response.proposal;
    };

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

    // Revalidation preserves bound links unchanged.
    const revalidated = f.workflows.revalidate(randomUUID(), auto, f.version);
    expect(revalidated.plan.links).toEqual(auto.plan.links);

    // Unknown investigation UUID is refused at publishProposal.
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
    const propose = () =>
      f.workflows.command(randomUUID(), f.epoch, {
        action: "propose",
        model: f.version,
        plan: { ...plan(), delivery: "working-copy" },
      });
    const r = propose();
    if (r.kind !== "workflow" || r.response.type !== "proposal")
      throw Error("proposal");
    const original = r.response.proposal;
    expect(original.plan.checks[0]).toMatchObject(check);
    expect(original.plan.checks.length).toBe(plan().checks.length + 1);
    writeFileSync(
      file,
      JSON.stringify({ checks: [{ ...check, command: "false" }] }),
    );
    expect(
      f.workflows.revalidate(randomUUID(), original, f.version).plan,
    ).toEqual(original.plan);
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
    const publish = (p: WorkflowPlan) =>
      f.workflows.command(randomUUID(), f.epoch, {
        action: "propose",
        model: f.version,
        plan: p,
      });
    const heavy = {
      name: "suite",
      command: "node --test",
      tier: "heavy" as const,
    };
    const behavior = { ...plan(), checks: [heavy] };
    expect(() => publish(behavior)).toThrow(
      expect.objectContaining({ detail: expect.stringContaining("checks:") }),
    );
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
    const r = publish(behavior);
    if (r.kind !== "workflow" || r.response.type !== "proposal")
      throw Error("missing proposal");
    const p = r.response.proposal;
    expect(p.plan.runnerInputs).toEqual(config.runnerInputs);
    expect(readableWorkflowPlan(p.plan)).toContain("tools/fixture.ini");
    expect(() => publish({ ...behavior, runnerInputs: [] })).toThrow(
      expect.objectContaining({
        detail: expect.stringContaining("runnerInputs"),
      }),
    );
    writeFileSync(
      path,
      JSON.stringify({ ...config, runnerInputs: ["other.ini"] }),
    );
    expect(f.workflows.revalidate(randomUUID(), p, f.version).plan).toEqual(
      p.plan,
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
    const propose = () => {
      const r = f.workflows.command(randomUUID(), f.epoch, {
        action: "propose",
        model: f.version,
        plan: { ...plan(), delivery: "working-copy" },
      });
      if (r.kind !== "workflow" || r.response.type !== "proposal")
        throw Error("proposal");
      return r.response.proposal;
    };
    const prior = propose();
    expect(prior.plan.testFile).toEqual(testFile);
    expect(readableWorkflowPlan(prior.plan)).toContain(
      JSON.stringify(testFile),
    );
    writeFileSync(file, JSON.stringify({ testFile: ["node", "{file}"] }));
    expect(propose().digest).not.toBe(prior.digest);
    expect(f.workflows.revalidate(randomUUID(), prior, f.version).plan).toEqual(
      prior.plan,
    );
    const testFiles = ["node", "adapter.mjs", "{report}", "--", "{files}"];
    writeFileSync(file, JSON.stringify({ testFile, testFiles }));
    const batch = propose();
    expect(batch.digest).not.toBe(prior.digest);
    expect(batch.plan.testFiles).toEqual(testFiles);
    expect(batch.plan.testFile).toBeUndefined();
    expect(readableWorkflowPlan(batch.plan)).toContain(
      JSON.stringify(testFiles),
    );
    expect(f.workflows.revalidate(randomUUID(), prior, f.version).plan).toEqual(
      prior.plan,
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
    const propose = (p: WorkflowPlan) => {
      const r = f.workflows.command(randomUUID(), f.epoch, {
        action: "propose",
        plan: p,
        model: f.version,
      });
      if (r.kind !== "workflow" || r.response.type !== "proposal")
        throw Error("proposal");
      return r.response.proposal;
    };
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
    // Shown with the rest of the agreement, so it is what gets approved.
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
    // What was bound stays bound when the same agreement is rebound; once the repo declares none, [] is accepted.
    declare({ build: [] });
    expect(propose({ ...plan(), build: [] }).plan.build).toEqual([]);
    expect(
      f.workflows.revalidate(randomUUID(), bound, f.version).plan.build,
    ).toEqual(bound.plan.build);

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
