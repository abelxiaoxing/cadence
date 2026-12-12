/** The owner revises an approved delivery on its own: scope, deviations and
 * the checks they set aside. Control flow only; no Git, service or provider. */
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkflowProposal } from "../src/service/contracts/workflow.ts";
import { AttemptFailure } from "../src/service/workflow-controller.ts";
import { WorkflowRefusal } from "../src/service/workflow-git.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { plan, sampleTasks } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

/** Every file of the controlled tree, so an edit anywhere is observed. */
const tree = vi.hoisted(() => ({
  files: new Map<string, string>(),
}));
vi.mock("../src/service/workflow-git.ts", async (original) => ({
  ...(await original<typeof import("../src/service/workflow-git.ts")>()),
  sourceIdentityAsync: async () => JSON.stringify([...tree.files]),
  workingSnapshot: async () => ({ git: true, paths: new Map(tree.files) }),
  gitHead: async () => "1".repeat(40),
}));
afterEach(() => {
  tree.files.clear();
});

const settled = {
  outcome: "completed",
  closed: true,
  exitCode: 0,
  output: "fixture",
  text: "",
  durationMs: 1,
  truncated: false,
  signal: null,
};
function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "workflow-revision-"));
  const definition = plan();
  definition.checks = [
    { name: "unit", command: "unit" },
    { name: "format", command: "format" },
  ];
  const proposal = {
    plan: definition,
    model: {},
    digest: "d".repeat(64),
  } as unknown as WorkflowProposal;
  const live = {
    proposal,
    abort: new AbortController(),
    delivered: new Set<string>(),
    notes: [] as string[],
    ...livePhases(),
    run: {
      id: randomUUID(),
      epoch: randomUUID(),
      status: "running",
      phase: "implementing",
      steps: [] as { id: string; kind: string; status: string }[],
      notice: "",
      revision: 0,
      scope: ["a.txt", "b.txt"],
      deviations: undefined as
        | { revision: number; item: string; waives: string[] }[]
        | undefined,
    },
  } as unknown as Live;
  const records = new Map<string, unknown>();
  /** What the next diagnosis worker replies. */
  const replies: object[] = [];
  const prompts: string[] = [];
  const { store, runner, verifier } = createWorkflowStack({
    cwd,
    root: join(cwd, "state"),
    o: { owner: { state: "idle" }, secrets: () => [] },
  });
  store.save = () => {};
  store.assertRunning = () => {};
  runner.evidence = () => "native evidence";
  store.write = (p: string, v: unknown) => {
    records.set(p, v);
    return {} as never;
  };
  runner.worker = async (
    _live,
    _cwd,
    name,
    prompt,
    _readonly,
    _version,
    _roots,
    kind = "implementation",
  ) => {
    prompts.push(prompt);
    const step = runner.step(live, name, kind);
    const reply = replies.shift();
    const result = {
      ...settled,
      outcome: "completed" as const,
      text: reply ? JSON.stringify(reply) : "",
    };
    runner.finishStep(live, step, result);
    return { result, step, report: null };
  };
  /** A failed step recovery can cite. */
  const failed = () => {
    const step = runner.step(live, "attempt", "implementation");
    runner.finishStep(live, step, {
      ...settled,
      outcome: "failed",
      exitCode: 1,
    });
    return step as { id: string };
  };
  return {
    store,
    runner,
    verifier,
    live,
    proposal,
    records,
    replies,
    prompts,
    failed,
    cwd,
  };
}
const reply = (evidence: string, extra: object = {}) => ({
  action: "continue",
  level: "repair",
  cause: "observed",
  evidence: [evidence],
  strategy: `approach ${randomUUID()}`,
  work: [],
  ...extra,
});

it("an edit outside the write scope is a fact recovery decides about; a protected path still refuses the run", async () => {
  const { store, verifier, live } = fixture();
  const step = { id: "implementation-step" };
  tree.files.set("a.txt", "before");
  // Inside the repository boundary: recoverable, citing the attempt's own step.
  const adopted = verifier.scoped(
    live,
    ["a.txt"],
    async () => {
      tree.files.set("a.txt", "after");
      tree.files.set("src/helper.ts", "new helper");
      return step;
    },
    store.cwd,
    (value: { id: string }) => [value.id],
  );
  await expect(adopted).rejects.toBeInstanceOf(AttemptFailure);
  await adopted.catch((error: AttemptFailure) => {
    expect(error.steps).toEqual([step.id]);
    expect(error.message).toContain("src/helper.ts");
    expect(error.message).toContain("level replan");
  });
  // The edits stay; in-scope ones are still counted as delivered.
  expect(tree.files.get("src/helper.ts")).toBe("new helper");
  expect(live.delivered.has("a.txt")).toBe(true);
  for (const path of [".env", "deploy/id_rsa", "certs/server.pem"]) {
    const refused = verifier.scoped(
      live,
      ["a.txt"],
      async () => {
        tree.files.set(path, "secret");
        return step;
      },
      store.cwd,
      (value: { id: string }) => [value.id],
    );
    await expect(refused, path).rejects.toBeInstanceOf(WorkflowRefusal);
    tree.files.delete(path);
  }
  // Without a step to cite there is nothing recovery could be bound to.
  await expect(
    verifier.scoped(live, ["a.txt"], async () => {
      tree.files.set("src/other.ts", "x");
    }),
  ).rejects.toBeInstanceOf(WorkflowRefusal);
});

it("a recorded revision extends the run's write scope, whatever the user's checkout holds for those paths", async () => {
  const { store, verifier, live, proposal, replies, prompts, failed, records } =
    fixture();
  let attempt = 0;
  const first = failed();
  replies.push(
    reply(first.id, {
      level: "replan",
      scope: ["shared/types.ts"],
      strategy: "extract the shared type",
    }),
  );
  await verifier.gate(live, store.cwd, proposal).verify("task a", async () => {
    if (++attempt === 1)
      throw new AttemptFailure("needs a shared type", [first.id]);
  });
  expect(live.run.scope).toEqual(["a.txt", "b.txt", "shared/types.ts"]);
  expect(store.scope(live, proposal)).toEqual([
    "a.txt",
    "b.txt",
    "shared/types.ts",
  ]);
  expect(live.run.revision).toBe(1);
  expect(
    records.get(join(store.root, "runs", live.run.id, "revisions", "1.json")),
  ).toMatchObject({ revision: 1, decision: { level: "replan" } });
  expect(prompts[0]).toContain("Current write scope: a.txt, b.txt");
  expect(prompts[0]).toContain("Least level for this decision: repair");
  expect(prompts[0]).toContain(
    "Dependency installation by revision: not allowed",
  );

  // What the user's checkout holds for a path decides nothing: the work is
  // isolated, and a landing deals with uncommitted changes when it gets there.
  const second = failed();
  replies.push(reply(second.id, { level: "replan", scope: ["docs/guide.md"] }));
  attempt = 0;
  await verifier.gate(live, store.cwd, proposal).verify("task b", async () => {
    if (++attempt === 1)
      throw new AttemptFailure("needs a document", [second.id]);
  });
  expect(live.run.scope).toEqual([
    "a.txt",
    "b.txt",
    "shared/types.ts",
    "docs/guide.md",
  ]);
  expect(prompts.at(-1)).not.toContain("could not be used");
  expect(prompts.at(-1)).toContain(
    "Current write scope: a.txt, b.txt, shared/types.ts",
  );
});

it("the owner refuses any proposed check waiver before recording, accepts an in-bounds replan instead", async () => {
  const { store, verifier, live, proposal, replies, prompts, failed } =
    fixture();
  const step = failed();
  replies.push(
    reply(step.id, {
      level: "deviate",
      deviation: {
        item: "clean format",
        reason: "timed out",
        delivered: "unchecked",
        waives: ["format"],
      },
    }),
    reply(step.id, { level: "replan", scope: ["test/fixture.ts"] }),
  );
  let attempts = 0;
  const gate = verifier.gate(live, store.cwd, proposal);
  await gate.verify("strict check", async () => {
    if (!attempts++) throw new AttemptFailure("format failed", [step.id]);
  });
  expect(live.run.revision).toBe(1);
  expect(live.run.deviations).toBeUndefined();
  expect(prompts.at(-1)).toContain("Strict acceptance");
  expect(live.run.scope).toEqual(["a.txt", "b.txt", "test/fixture.ts"]);
});

it("changes found outside the scope when a candidate is about to be committed go to recovery as their own failed step; a protected path is left to the commit's refusal", async () => {
  const { store, runner, live } = fixture();
  const changed = vi.spyOn(
    await import("../src/service/workflow-git.ts"),
    "changedPaths",
  );
  try {
    changed.mockResolvedValue(["a.txt", "src/extra.ts"]);
    const failed = runner.leftOutside(live, store.cwd, ["a.txt", "b.txt"]);
    await expect(failed).rejects.toBeInstanceOf(AttemptFailure);
    const step = live.run.steps.at(-1) as {
      id: string;
      kind: string;
      status: string;
      text: string;
    };
    expect(step).toMatchObject({ kind: "check", status: "failed" });
    expect(step.text).toContain("src/extra.ts");
    await failed.catch((error: AttemptFailure) => {
      expect(error.steps).toEqual([step.id]);
      expect(error.message).toContain("level replan");
    });
    // Everything inside the scope: nothing to say.
    changed.mockResolvedValue(["a.txt"]);
    await expect(
      runner.leftOutside(live, store.cwd, ["a.txt", "b.txt"]),
    ).resolves.toBeUndefined();
    // A credential path is not something a revision could adopt.
    changed.mockResolvedValue([".env"]);
    const steps = live.run.steps.length;
    await expect(
      runner.leftOutside(live, store.cwd, ["a.txt"]),
    ).resolves.toBeUndefined();
    expect(live.run.steps).toHaveLength(steps);
  } finally {
    changed.mockRestore();
  }
});
it("a revision made while assignments are scheduled is told the route, changes it, and leaves a new assignment's paths to that assignment", async () => {
  const { store, verifier, live, proposal, replies, prompts, failed, records } =
    fixture();
  const child = join(store.cwd, "tasks", "a");
  const revised: unknown[] = [];
  const repairs: string[][] = [];
  Object.assign(live, {
    delivery: { view: { worktreeRoot: store.cwd } },
  });
  live.routing.owned = new Map([[child, ["a.txt"]]]);
  live.routing.route = {
    tasks: sampleTasks(),
    revise: (route, revision) => {
      revised.push({ route, revision });
      return "Assignments added: e.";
    },
  };
  Object.assign(live.run, {
    tasks: [
      { id: "a", title: "A", after: [], state: "running" },
      { id: "b", title: "B", after: [], state: "queued" },
    ],
  });
  verifier.editAttempt = async (_l, _c, _p, _id, _prompt, writes) => {
    repairs.push(writes);
    return { id: _id } as never;
  };
  const first = failed();
  const added = {
    id: "e",
    title: "E",
    instructions: "Create the shared entry",
    writes: ["lib/e.ts"],
    after: ["a"],
  };
  replies.push(
    reply(first.id, {
      level: "replan",
      strategy: "split the entry out",
      scope: ["lib/e.ts", "lib/shared.ts"],
      work: [
        { title: "share", instructions: "Move it", writes: ["lib/shared.ts"] },
      ],
      route: { add: [added] },
    }),
  );
  let attempt = 0;
  await verifier
    .gate(live, child, proposal)
    .verify("assignment a", async () => {
      if (++attempt === 1)
        throw new AttemptFailure("needs an entry", [first.id]);
    });
  // The diagnosis saw what is still waiting and what it would write.
  expect(prompts[0]).toContain("Assignments of the current route");
  expect(prompts[0]).toContain("- a [running; writes a.txt] A");
  expect(prompts[0]).toContain("- b [queued; writes b.txt] B");
  expect(revised).toEqual([{ route: { drop: [], add: [added] }, revision: 1 }]);
  expect(live.run.notice).toContain("Assignments added: e.");
  // Both paths join the run's scope; this tree owns only what its own work writes.
  expect(live.run.scope).toEqual([
    "a.txt",
    "b.txt",
    "lib/e.ts",
    "lib/shared.ts",
  ]);
  expect(live.routing.owned?.get(child)).toEqual(["a.txt", "lib/shared.ts"]);
  expect(repairs).toEqual([["lib/shared.ts"]]);
  expect(
    records.get(join(store.root, "runs", live.run.id, "revisions", "1.json")),
  ).toMatchObject({ decision: { route: { add: [{ id: "e" }] } } });

  // Once assignments are no longer scheduled there is no route to revise: the
  // diagnosis is told so and decides with work items instead.
  live.routing.route = undefined;
  const second = failed();
  replies.push(
    reply(second.id, { level: "replan", route: { drop: ["b"] } }),
    reply(second.id, { level: "replan" }),
  );
  attempt = 0;
  await verifier
    .gate(live, store.cwd, proposal)
    .verify("verification", async () => {
      if (++attempt === 1)
        throw new AttemptFailure("checks failed", [second.id]);
    });
  expect(prompts.at(-1)).toContain("No assignment is waiting to start");
  expect(prompts.at(-1)).not.toContain("Assignments of the current route");
  expect(revised).toHaveLength(1);
});

it("a detached child that dirtied an integrated sibling path can dispatch a restore-only work item without adopting ownership, while clean sibling paths stay blocked", async () => {
  const { store, runner, verifier, live, proposal, replies, prompts, failed } =
    fixture();
  const child = join(store.cwd, "tasks", "a");
  const base = "1".repeat(40);
  const head = "2".repeat(40);
  Object.assign(live, {
    delivery: {
      view: {
        worktreeRoot: store.cwd,
        workspace: { head },
        artifacts: [{ id: "a", path: child, base }],
      },
    },
  });
  live.routing.owned = new Map([[child, ["a.txt"]]]);
  const gitMod = await import("../src/service/workflow-git.ts");
  const committedSpy = vi
    .spyOn(gitMod, "committedPaths")
    .mockResolvedValue(["RELEASE_NOTES.md"]);
  let dirtyFiles = ["a.txt", "RELEASE_NOTES.md"];
  const changedSpy = vi
    .spyOn(gitMod, "changedPaths")
    .mockImplementation(async () => [...dirtyFiles]);
  try {
    verifier.editAttempt = async (_l, _c, _p, id, _prompt, writes) => {
      if (writes.includes("RELEASE_NOTES.md")) {
        // Simulate restoring RELEASE_NOTES.md to HEAD cleanly.
        dirtyFiles = ["a.txt"];
      }
      return { id } as never;
    };
    const errStep = failed();
    // 1) Trying to adopt RELEASE_NOTES.md WITHOUT a restore work item is refused.
    // 2) Dispatching a restore work item for RELEASE_NOTES.md succeeds without adding it to child ownership.
    replies.push(
      reply(errStep.id, {
        level: "replan",
        scope: ["RELEASE_NOTES.md"],
        work: [],
      }),
      reply(errStep.id, {
        level: "replan",
        scope: ["RELEASE_NOTES.md"],
        work: [
          {
            title: "Restore RELEASE_NOTES.md",
            instructions: "Restore to HEAD",
            writes: ["RELEASE_NOTES.md"],
          },
        ],
      }),
    );
    let attempt = 0;
    await verifier
      .gate(live, child, proposal)
      .verify("assignment a", async () => {
        if (++attempt === 1)
          throw new AttemptFailure("outside write scope: RELEASE_NOTES.md", [
            errStep.id,
          ]);
      });
    expect(prompts[0]).toContain("owned by a completed or running sibling");
    expect(prompts[1]).toContain("cannot be kept here");
    expect(live.routing.owned?.get(child)).toEqual(["a.txt"]);
    expect(live.run.scope ?? []).not.toContain("RELEASE_NOTES.md");

    // 3) Now that RELEASE_NOTES.md is clean, attempting to edit it from this
    // stale child fork MUST still be refused (prevents recreating sibling output).
    dirtyFiles = ["a.txt"];
    const errStep2 = failed();
    replies.push(
      reply(errStep2.id, {
        level: "replan",
        scope: ["RELEASE_NOTES.md"],
        work: [
          {
            title: "Edit sibling file",
            instructions: "Recreate sibling work",
            writes: ["RELEASE_NOTES.md"],
          },
        ],
      }),
      reply(errStep2.id, {
        level: "repair",
        work: [{ title: "Fix a.txt", instructions: "Fix", writes: ["a.txt"] }],
      }),
    );
    attempt = 0;
    await verifier
      .gate(live, child, proposal)
      .verify("assignment a 2", async () => {
        if (++attempt === 1)
          throw new AttemptFailure("other failure", [errStep2.id]);
      });
    expect(prompts.at(-1)).toContain(
      "These paths changed in the combined candidate after this detached assignment forked: RELEASE_NOTES.md",
    );

    // 4) Multi-work-item batch keeps restoreOnly enforced across ALL work items
    // in that revision: if item 2 re-dirties RELEASE_NOTES.md, execute rejects.
    dirtyFiles = ["a.txt", "RELEASE_NOTES.md"];
    let calls = 0;
    verifier.editAttempt = async (_l, _c, _p, id, _prompt, writes) => {
      calls++;
      if (writes.includes("RELEASE_NOTES.md")) {
        dirtyFiles = calls === 1 ? ["a.txt"] : ["a.txt", "RELEASE_NOTES.md"];
      }
      return runner.step(live, id, "implementation");
    };
    const errStep3 = failed();
    replies.push(
      reply(errStep3.id, {
        level: "replan",
        scope: ["RELEASE_NOTES.md"],
        work: [
          {
            title: "Restore RELEASE_NOTES.md",
            instructions: "Restore to HEAD",
            writes: ["RELEASE_NOTES.md"],
          },
          {
            title: "Re-dirty RELEASE_NOTES.md",
            instructions: "Accidental re-edit",
            writes: ["RELEASE_NOTES.md"],
          },
        ],
      }),
      reply(errStep3.id, {
        action: "blocked",
        blocker: "tool",
        strategy: "stop test",
        work: [],
      }),
    );
    await expect(
      verifier
        .gate(live, child, proposal)
        .verify("assignment a multi-batch", async () => {
          throw new AttemptFailure("outside write scope: RELEASE_NOTES.md", [
            errStep3.id,
          ]);
        }),
    ).rejects.toThrow("Delivery blocked (tool)");
    expect(prompts.at(-1)).toContain(
      "Detached assignment repair left sibling-owned path(s) modified",
    );
  } finally {
    committedSpy.mockRestore();
    changedSpy.mockRestore();
  }
});
