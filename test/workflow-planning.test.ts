/** Delivery agreement, managed links and post-approval route planning
 * and deterministic planning gates with controlled worker ports. */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ChoiceVersion } from "../src/service/contracts/models.ts";
import type {
  WorkflowPlan,
  WorkflowRun,
} from "../src/service/contracts/workflow.ts";
import { readableWorkflowPlan } from "../src/service/contracts/workflow.ts";
import { decodeRoutePlan } from "../src/service/workflow-controller.ts";
import { deliveryObservation } from "../src/service/workflow-delivery.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { Workflows } from "../src/service/workflows.ts";
import { deliveryFixture } from "./helpers/delivery-fixture.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";
import { plan } from "./helpers/workflow-plan.ts";
import { livePhases } from "./helpers/workflow-stack.ts";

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

it("binds configured test draft tools at publication, never adds them during revalidation", () => {
  const f = planningFixture();
  try {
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
    expect(prior.plan.testTools).toBeUndefined();
    writeFileSync(
      join(f.root, "package.json"),
      JSON.stringify({
        devDependencies: { "@biomejs/biome": "2", typescript: "6" },
      }),
    );
    writeFileSync(join(f.root, "biome.json"), "{}");
    expect(propose().plan.testTools).toBeUndefined();
    for (const tool of ["@biomejs/biome", "typescript"]) {
      const dir = join(f.root, "node_modules", tool);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), "{}");
    }
    const next = propose();
    expect(next.plan.testTools).toEqual(["biome", "typescript"]);
    expect(readableWorkflowPlan(next.plan)).toMatch(
      /before freezing.*Biome.*TypeScript/i,
    );
    expect(next.digest).not.toEqual(prior.digest);
    expect(f.workflows.revalidate(randomUUID(), prior, f.version).plan).toEqual(
      prior.plan,
    );
    expect(f.workflows.proposal(next.id).plan).toEqual(next.plan);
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

it("planRoute corrects objections, checks ignored paths and links, and persists the route for implementation and cleanup", async () => {
  const f = planningFixture({
    ignoreFile: "node_modules/\nignored/\n",
    createNodeModules: true,
  });
  try {
    const p = plan();
    p.acceptanceKind = "command";
    delete p.links;
    p.areas = ["src/core"];
    const proposed = f.workflows.command(randomUUID(), f.epoch, {
      action: "propose",
      plan: p,
      model: f.version,
    });
    if (proposed.kind !== "workflow" || proposed.response.type !== "proposal")
      throw Error("proposal");
    const proposal = proposed.response.proposal;
    expect(proposal.plan.links).toEqual([
      { path: "node_modules", placement: "worktree" },
    ]);

    const { store, runner, planner } = f.workflows;
    const written = new Map<string, unknown>();
    const prompts: string[] = [];
    const kinds: string[] = [];
    const phases: string[] = [];
    const makeLive = () => {
      const id = randomUUID();
      const d = deliveryObservation(
        {
          target: { ...proposal.delivery!.target, head: f.base },
        },
        join(f.c.stateHome, "worktrees"),
        id,
        "planned-route",
      );
      const run: WorkflowRun = {
        id,
        epoch: f.epoch,
        goal: proposal.plan.goal,
        status: "running",
        phase: "planning",
        steps: [],
        revision: 0,
        notice: "",
        mergedCommit: null,
        humanReviewed: false,
        execution: f.execution,
        delivery: d,
      };
      return {
        run,
        execution: f.execution,
        proposal,
        abort: new AbortController(),
        delivered: new Set<string>(),
        notes: [] as string[],
        ...livePhases(),
      } as unknown as Live;
    };

    // Case 1: InvalidRoute (1st reply writes inside linked node_modules, 2nd writes ignored file)
    // Both objections return to the same worker before it submits its final route.
    const live1 = makeLive();
    const replies = [
      JSON.stringify({
        required: [null, "bad-link"].map((task) => ({
          task,
          expectation: "Expected output",
          inputs: ["package.json"],
          check: "outputs",
        })),
        tasks: [
          {
            id: "bad-link",
            title: "Overlap link",
            instructions: "bad",
            writes: ["node_modules/x.js"],
            after: [],
          },
        ],
      }),
      JSON.stringify({
        required: [null, "bad-ignore"].map((task) => ({
          task,
          expectation: "Expected output",
          inputs: ["package.json"],
          check: "outputs",
        })),
        tasks: [
          {
            id: "bad-ignore",
            title: "Ignored write",
            instructions: "bad",
            writes: ["ignored/out.txt"],
            after: [],
          },
        ],
      }),
      JSON.stringify({
        required: [null, "core", "follow"].map((task) => ({
          task,
          expectation: "Expected output",
          inputs: ["package.json"],
          check: "outputs",
        })),
        tasks: [
          {
            id: "core",
            title: "Core",
            instructions: "Create a.txt",
            writes: ["a.txt"],
            after: [],
            reads: [],
          },
          {
            id: "follow",
            title: "Follow",
            instructions: "Create b.txt",
            writes: ["b.txt"],
            after: ["core"],
            reads: [],
          },
        ],
        supportingReads: [{ path: "AGENTS.md", reason: "Check house rules" }],
        documents: ["README.md"],
      }),
    ];
    store.save = vi.fn((l: Live) => {
      phases.push(l.run.phase);
    });
    store.write = vi.fn((path: string, value: unknown) => {
      written.set(path, value);
      return {} as never;
    });
    let workerSpy: ReturnType<typeof vi.fn> = vi.fn(
      async (
        _l: unknown,
        _cwd: string,
        _id: string,
        prompt: string,
        readonly: boolean,
        _v: unknown,
        _r: unknown,
        kind = "planning",
        _label?: string,
        check?: (text: string, secrets: string[]) => Promise<string | null>,
      ) => {
        expect(readonly).toBe(true);
        prompts.push(prompt);
        kinds.push(kind);
        expect(await check!(replies.shift()!, [])).toContain(
          "overlap owner-managed dependency links",
        );
        expect(await check!(replies.shift()!, [])).toContain("ignored by Git");
        const text = replies.shift()!;
        for (const mutable of ["a.txt", "README.md"]) {
          const frozenOutput = JSON.parse(text);
          frozenOutput.required[0].inputs = [mutable];
          expect(await check!(JSON.stringify(frozenOutput), [])).toContain(
            "required.inputs",
          );
        }
        const sharedCase = JSON.parse(text);
        sharedCase.required[1] = {
          task: "core",
          expectation: "API behavior",
          inputs: [],
          runner: "node",
          file: "test/api.test.mjs",
          name: "API behavior",
        };
        sharedCase.tasks[0].writes.push("test/api.test.mjs");
        sharedCase.required[0].inputs = ["test/api.test.mjs"];
        expect(await check!(JSON.stringify(sharedCase), [])).toContain(
          "immutable",
        );
        sharedCase.tasks[0].writes.pop();
        expect(await check!(JSON.stringify(sharedCase), [])).toBeNull();
        sharedCase.required[1].config = "missing/tsconfig.json";
        expect(await check!(JSON.stringify(sharedCase), [])).toContain(
          "existing plain TypeScript config",
        );
        expect(await check!(text, [])).toBeNull();
        // No side effect even on a valid preflight.
        expect(written.has(store.path(live1.run.id, "route.json"))).toBe(false);
        expect(live1.run.tasks).toBeUndefined();
        return {
          result: {
            outcome: "completed" as const,
            closed: true,
            exitCode: 0,
            text,
            output: text,
            truncated: false,
            durationMs: 1,
            signal: null,
          },
          step: {
            id: "plan-route",
            kind: "planning" as const,
            status: "completed" as const,
            text,
            exitCode: 0,
            truncated: false,
          },
          report: null,
        };
      },
    );
    runner.worker = workerSpy as typeof runner.worker;

    await planner.planRoute(live1, f.root, proposal);
    expect(kinds).toEqual(["planning"]);
    expect(phases).toContain("planning");
    expect(prompts[0]).toContain("src/core");
    expect(prompts[0]).toContain("node_modules");
    expect(prompts[0]).toContain("Approved IDs and baseline kinds");
    expect(prompts[0]).toMatch(/preserve.*omit red.*null/);
    expect(prompts[0]).toMatch(/multiple tasks.*independent.*file.*name/);
    expect(workerSpy).toHaveBeenCalledTimes(1);
    expect(live1.routing.planned).toMatchObject({
      documents: ["README.md"],
      supportingReads: [{ path: "AGENTS.md", reason: "Check house rules" }],
    });
    expect(live1.run.scope).toEqual(
      expect.arrayContaining(["a.txt", "b.txt", "README.md"]),
    );
    expect(live1.run.tasks?.map((t) => t.id)).toEqual(["core", "follow"]);
    expect(written.get(store.path(live1.run.id, "route.json"))).toMatchObject({
      documents: ["README.md"],
    });

    // Case 2: Planner returns { action: "blocked", reason } -> cleanly aborts without retries.
    const live2 = makeLive();
    const blockedStep = {
      id: "plan-route-1",
      kind: "planning" as const,
      status: "completed" as "completed" | "blocked",
      text: "",
      exitCode: 0,
      truncated: false,
    };
    workerSpy = vi.fn(async () => ({
      result: {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        text: JSON.stringify({
          action: "blocked",
          reason: "Target architecture conflict cannot be satisfied.",
        }),
        output: "",
        truncated: false,
        durationMs: 1,
        signal: null,
      },
      step: blockedStep,
      report: null,
    }));
    runner.worker = workerSpy as typeof runner.worker;
    await expect(planner.planRoute(live2, f.root, proposal)).rejects.toThrow(
      "Target architecture conflict cannot be satisfied.",
    );
    expect(workerSpy).toHaveBeenCalledTimes(1);
    expect(blockedStep.status).toBe("blocked");

    // Case 3: uncommitted changes in the user's checkout to a planned write
    // path do not refuse the route: work is isolated from them, and the
    // landing deals with them when it gets there.
    writeFileSync(join(f.root, "dirty.txt"), "uncommitted user edit\n");
    const live3 = makeLive();
    workerSpy = vi.fn(async () => ({
      result: {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        text: JSON.stringify({
          required: [null, "touch-dirty"].map((task) => ({
            task,
            expectation: "Expected output",
            inputs: ["package.json"],
            check: "outputs",
          })),
          tasks: [
            {
              id: "touch-dirty",
              title: "Edit dirty",
              instructions: "Modify dirty.txt",
              writes: ["dirty.txt"],
              after: [],
            },
          ],
        }),
        output: "",
        truncated: false,
        durationMs: 1,
        signal: null,
      },
      step: {
        id: "plan-route-1",
        kind: "planning" as const,
        status: "completed" as const,
        text: "",
        exitCode: 0,
        truncated: false,
      },
      report: null,
    }));
    runner.worker = workerSpy as typeof runner.worker;
    await planner.planRoute(live3, f.root, proposal);
    expect(workerSpy).toHaveBeenCalledTimes(1);
    expect(live3.routing.planned?.tasks.map((t) => t.id)).toEqual([
      "touch-dirty",
    ]);

    // Case 4: git check-ignore runs against `integration` (not this.cwd) and fails
    // closed when git check-ignore exits with an error code (non-0, non-1).
    const nonGitDir = join(f.c.stateHome, "not-a-git-worktree");
    mkdirSync(nonGitDir, { recursive: true });
    const live4 = makeLive();
    workerSpy = vi.fn(async () => ({
      result: {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        text: JSON.stringify({
          required: [null, "ok"].map((task) => ({
            task,
            expectation: "Expected output",
            inputs: ["package.json"],
            check: "outputs",
          })),
          tasks: [
            {
              id: "ok",
              title: "Ok",
              instructions: "Create c.txt",
              writes: ["c.txt"],
              after: [],
            },
          ],
        }),
        output: "",
        truncated: false,
        durationMs: 1,
        signal: null,
      },
      step: {
        id: "plan-route-1",
        kind: "planning" as const,
        status: "completed" as const,
        text: "",
        exitCode: 0,
        truncated: false,
      },
      report: null,
    }));
    runner.worker = workerSpy as typeof runner.worker;
    await expect(
      planner.planRoute(live4, nonGitDir, proposal),
    ).rejects.toMatchObject({
      code: "unavailable",
      detail: expect.stringMatching(/git check-ignore/i),
    });
    expect(workerSpy).toHaveBeenCalledTimes(1);
  } finally {
    f.close();
  }
});

it("security hardening: auto-discovered links filter secret-bearing paths and decodeRoutePlan forbids .cadence/ writes and sanitizes readings", () => {
  const secret = "secret-workspace-token-99";
  const f = planningFixture({
    ignoreFile: "node_modules/\n**/node_modules/\n",
    createNodeModules: true,
    secrets: [secret],
  });
  try {
    mkdirSync(join(f.root, secret, "node_modules", "dep"), { recursive: true });
    const p = plan();
    delete p.links;
    const r = f.workflows.command(randomUUID(), f.epoch, {
      action: "propose",
      plan: p,
      model: f.version,
    });
    if (r.kind !== "workflow" || r.response.type !== "proposal")
      throw Error("proposal");
    expect(r.response.proposal.plan.links).toEqual([
      { path: "node_modules", placement: "worktree" },
    ]);

    // decodeRoutePlan rejects .cadence/ in tasks[].writes.
    expect(() =>
      decodeRoutePlan(
        JSON.stringify({
          tasks: [
            {
              id: "bad-cadence",
              title: "Touch cadence",
              instructions: "Update project knowledge",
              writes: [".cadence/project.md"],
            },
          ],
        }),
      ),
    ).toThrow(/\.cadence\//);
    // decodeRoutePlan rejects a secret literal in reads[].path.
    expect(() =>
      decodeRoutePlan(
        JSON.stringify({
          tasks: [
            {
              id: "core",
              title: "Core",
              instructions: "Edit a.txt",
              writes: ["a.txt"],
              reads: [{ path: `${secret}/file.ts`, reason: "Inspect" }],
            },
          ],
        }),
        { secrets: [secret] },
      ),
    ).toThrow(/protected text/);

    // Prose around a submission is never salvaged: the cadence_route tool
    // serialized the text itself.
    expect(() =>
      decodeRoutePlan(
        `Here is the route:\n${JSON.stringify({ tasks: [{ id: "core", title: "Core", instructions: "Edit a.txt", writes: ["a.txt"] }] })}\nDone.`,
        { secrets: [secret] },
      ),
    ).toThrow(/JSON object/i);

    // Secret literals inside reads[].reason & supportingReads[].reason of the
    // submission are sanitized.
    const submitted = JSON.stringify({
      required: [null, "core"].map((task) => ({
        task,
        check: "fixture",
        inputs: [],
        expectation: "passes",
      })),
      tasks: [
        {
          id: "core",
          title: "Core",
          instructions: "Edit a.txt",
          writes: ["a.txt"],
          reads: [
            {
              path: "AGENTS.md",
              section: `Sec ${secret}`,
              reason: `Avoid ${secret}`,
            },
          ],
        },
      ],
      supportingReads: [{ path: "AGENTS.md", reason: `Check ${secret}` }],
    });
    const decoded = decodeRoutePlan(submitted, { secrets: [secret] });
    expect(JSON.stringify(decoded)).not.toContain(secret);
    expect(decoded.supportingReads[0].reason).toContain("[redacted]");

    // decodeRoutePlan refuses more than WORKFLOW_LIMITS.scope (1024) unique write paths.
    const manyTasks = Array.from({ length: 16 }, (_, t) => ({
      id: `t-${t}`,
      title: `Task ${t}`,
      instructions: "Touch files",
      writes: Array.from({ length: 65 }, (_, j) => `a${t}/f${j}`),
    }));
    expect(() => decodeRoutePlan(JSON.stringify({ tasks: manyTasks }))).toThrow(
      /1024-entry limit/,
    );
  } finally {
    f.close();
  }
});
