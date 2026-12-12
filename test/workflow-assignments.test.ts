/** How the owner runs an agreement's assignments: which run side by side in
 * their own worktrees, which wait, and what happens when one fails. Scheduling
 * only; workers, Git and the delivery owner are controlled stand-ins. */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type {
  WorkflowProposal,
  WorkflowTask,
} from "../src/service/contracts/workflow.ts";
import { runnerInputs } from "../src/service/workflow-acceptance.ts";
import { InvalidDecision } from "../src/service/workflow-controller.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { plan } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

vi.mock("../src/service/workflow-git.ts", async (original) => ({
  ...(await original<typeof import("../src/service/workflow-git.ts")>()),
  assertWorkflowScope: async () => [],
  assertWorkflowCommit: async () => [],
  gitHead: async () => "c".repeat(40),
}));

const CANDIDATE = "/controlled/run/integration";
const task = (
  id: string,
  writes: string[],
  after: string[] = [],
): WorkflowTask => ({
  id,
  title: id.toUpperCase(),
  instructions: `Do ${id}`,
  writes,
  after,
  reads: [],
});
function fixture(
  tasks: WorkflowTask[],
  options: { delivery?: boolean; fail?: string[] } = {},
) {
  const definition = plan();
  const proposal = { plan: definition, model: {} };
  const events: string[] = [];
  /** A test holds an assignment open by putting a gate here before it starts. */
  const gates = new Map<string, Promise<void>>();
  const attempts: {
    id: string;
    cwd: string;
    writes: string[];
    prompt: string;
  }[] = [];
  let active = 0,
    peak = 0;
  const live = {
    proposal,
    abort: new AbortController(),
    delivered: new Set<string>(),
    execution: { cwd: "/controlled/checkout" },
    ...livePhases({
      routing: {
        planned: { tasks, required: [], documents: [], supportingReads: [] },
        acceptance: {
          probes: [null, ...tasks.map((t) => t.id)].map((task) => ({
            task,
            expectation: "output",
            inputs: [],
            check: "outputs",
          })),
          digest: "e".repeat(64),
          inputs: {},
          runner: runnerInputs(
            CANDIDATE,
            "",
            definition.checks.map((c) => c.command),
            [],
          ),
        },
      },
    }),
    delivery:
      options.delivery === false
        ? undefined
        : {
            view: { worktreeRoot: CANDIDATE },
            childPath: (id: string) => `/controlled/run/tasks/${id}`,
            createChild: async (
              id: string,
              git: (args: string[]) => Promise<unknown>,
            ) => {
              const path = `/controlled/run/tasks/${id}`;
              await git(["worktree", "add", "--detach", path]);
              return path;
            },
            assertTip: async () => "1".repeat(40),
            update: () => {},
            pinCheckpoint: async () => {},
            applied: (path: string) => events.push(`applied ${path}`),
            removeChild: async (
              path: string,
              remove: (p: string, check: () => Promise<void>) => Promise<void>,
            ) => remove(path, async () => {}),
          },
    run: {
      id: randomUUID(),
      status: "running",
      phase: "implementing",
      steps: [],
      tasks: undefined as
        | { id: string; state: string; title: string; revision?: number }[]
        | undefined,
    },
  };
  const { store, runner, verifier, planner } = createWorkflowStack({
    cwd: "/controlled/checkout",
    root: "/controlled/state",
    o: {
      owner: { state: "idle" },
      secrets: () => [],
    },
  });
  store.save = () => {};
  store.assertRunning = () => {
    if (live.abort.signal.aborted) throw new Error("canceled");
  };
  verifier.checkAssignment = async (_live, cwd, _p, task) => {
    events.push("verified " + task + " " + cwd);
    const { sourceIdentityAsync } = await import(
      "../src/service/workflow-git.ts"
    );
    return { scope: [], source: await sourceIdentityAsync(cwd, []) };
  };
  verifier.runAssignment = async (_live, _cwd, _p, _stage, lifecycle) => {
    await lifecycle.initial();
    await lifecycle.postCheck?.();
  };
  runner.setup = async (_live, cwd) => {
    events.push(`setup ${cwd}`);
  };
  verifier.editAttempt = async (_live, cwd, _p, id, prompt, writes) => {
    attempts.push({ id, cwd, writes: [...writes], prompt });
    events.push(`start ${id}`);
    peak = Math.max(peak, ++active);
    try {
      await (gates.get(id) ?? new Promise((r) => setImmediate(r)));
      if (options.fail?.includes(id)) throw new Error(`terminal ${id}`);
    } finally {
      active--;
      events.push(`end ${id}`);
    }
    return { id } as never;
  };
  runner.commit = async (_live, cwd, _allowed, _message, _before, title) => {
    events.push(`${title} in ${cwd}`);
    return title === "commit-assignments" ? null : "d".repeat(40);
  };
  runner.gitStep = (async (_live, _cwd, title, body) =>
    body(
      async (args) => {
        events.push(`${title}: git ${args.slice(0, 2).join(" ")}`);
        return {
          outcome: "completed",
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 0,
          text: "",
          output: "",
          truncated: false,
        };
      },
      async () => ({
        outcome: "completed",
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 0,
        text: "",
        output: "",
        truncated: false,
      }),
    )) as typeof runner.gitStep;
  const run = () =>
    planner.assignments(
      live as unknown as Live,
      CANDIDATE,
      proposal as unknown as WorkflowProposal,
    );
  const states = () =>
    Object.fromEntries((live.run.tasks ?? []).map((t) => [t.id, t.state]));
  return {
    planner,
    verifier,
    live,
    events,
    gates,
    attempts,
    run,
    states,
    peak: () => peak,
  };
}
/** A gate the test opens itself. */
function gate() {
  let open!: () => void;
  const closed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { closed, open };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

it("independent assignments run side by side in their own worktrees; a dependent one waits for both and then runs in the candidate", async () => {
  const f = fixture([
    task("a", ["src/a.ts"]),
    task("b", ["src/b.ts"]),
    task("c", ["src/index.ts"], ["a", "b"]),
  ]);
  await f.run();
  expect(f.peak()).toBe(2);
  expect(f.states()).toEqual({
    a: "completed",
    b: "completed",
    c: "completed",
  });
  const at = (text: string) => f.events.indexOf(text);
  // What was in the candidate is committed before anything forks from it.
  expect(at(`commit-assignments in ${CANDIDATE}`)).toBe(0);
  for (const id of ["a", "b"]) {
    const child = `/controlled/run/tasks/${id}`;
    const order = [
      `worktree-${id}: git worktree add`,
      `setup ${child}`,
      `start ${id}`,
      `end ${id}`,
      `commit-${id} in ${child}`,
      `integrate-${id}: git cherry-pick --no-edit`,
      `applied ${child}`,
      `worktree-remove-${id}: git worktree remove`,
    ].map(at);
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(order.every((index) => index >= 0)).toBe(true);
  }
  // Both ran together, and c started only after both were integrated.
  expect(at("start b")).toBeLessThan(at("end a"));
  expect(at("start c")).toBeGreaterThan(at("applied /controlled/run/tasks/a"));
  expect(at("start c")).toBeGreaterThan(at("applied /controlled/run/tasks/b"));
  const c = f.attempts.find((a) => a.id === "c");
  expect(c?.cwd).toBe(CANDIDATE);
  expect(c?.prompt).toContain(
    "Predecessor assignments already applied here: a, b",
  );
  expect(f.attempts.find((a) => a.id === "a")?.writes).toEqual(["src/a.ts"]);
  expect(f.attempts.find((a) => a.id === "a")?.prompt).toContain(
    "This is a detached snapshot",
  );
  expect(f.attempts.find((a) => a.id === "a")?.prompt).toContain(
    "do not run whole-repository test suites",
  );
  expect(c?.prompt).not.toContain("This is a detached snapshot");
  expect(f.live.routing.owned).toBeUndefined();
});

it("a plan with no two assignments able to start together runs exactly as before: one at a time in the candidate", async () => {
  const f = fixture([
    task("a", ["a.txt"]),
    task("b", ["b.txt"], ["a"]),
    task("c", ["c.txt"], ["b"]),
  ]);
  await f.run();
  expect(f.peak()).toBe(1);
  expect(f.attempts.map((a) => [a.id, a.cwd])).toEqual([
    ["a", CANDIDATE],
    ["b", CANDIDATE],
    ["c", CANDIDATE],
  ]);
  expect(f.events.some((e) => e.includes("worktree"))).toBe(false);
  expect(f.events.some((e) => e.includes("cherry-pick"))).toBe(false);
});

it("independent assignments run concurrently up to the default worker cap, and never concurrently without worktrees", async () => {
  const tasks = Array.from({ length: 10 }, (_, i) =>
    task(`t${i}`, [`t${i}.txt`]),
  );
  const all = fixture(tasks);
  await all.run();
  expect(all.peak()).toBe(4);
  expect(Object.values(all.states())).toEqual(Array(10).fill("completed"));
  // A delivery without worktrees never runs two together.
  const serial = fixture(tasks, { delivery: false });
  await serial.run();
  expect(serial.peak()).toBe(1);
  expect(serial.events.some((e) => e.includes("worktree"))).toBe(false);
});

it("assignments that would write the same path never run together, whichever names the wider path", async () => {
  const f = fixture([
    task("wide", ["src"]),
    task("narrow", ["src/x.ts"]),
    task("other", ["docs"]),
  ]);
  const hold = gate();
  f.gates.set("wide", hold.closed);
  const running = f.run();
  await settle();
  await settle();
  // `other` runs beside `wide`; `narrow` waits because `wide` owns its path.
  expect(f.states()).toMatchObject({
    wide: "running",
    other: "completed",
    narrow: "queued",
  });
  hold.open();
  await running;
  expect(f.states().narrow).toBe("completed");
  const at = (text: string) => f.events.indexOf(text);
  expect(at("start narrow")).toBeGreaterThan(
    at("applied /controlled/run/tasks/wide"),
  );
});

it("when one assignment fails, the others already running are joined, nothing more is integrated or started, and their work stays in their worktrees", async () => {
  const f = fixture(
    [
      task("a", ["a.txt"]),
      task("b", ["b.txt"]),
      task("c", ["c.txt"]),
      task("d", ["d.txt"], ["b"]),
    ],
    { fail: ["a"] },
  );
  const hold = gate();
  f.gates.set("b", hold.closed);
  const running = f.run();
  let settled = false;
  void running
    .catch(() => {})
    .then(() => {
      settled = true;
    });
  await settle();
  await settle();
  await settle();
  // a failed and c finished, but the stage has not ended: b is still running.
  expect(f.states()).toMatchObject({ a: "failed", b: "running" });
  expect(settled).toBe(false);
  hold.open();
  await expect(running).rejects.toThrow("terminal a");
  expect(f.events).toContain("end b");
  // b finished after the failure: not integrated, and d never started.
  expect(f.events.some((e) => e.startsWith("integrate-b"))).toBe(false);
  expect(f.events).not.toContain("start d");
  expect(f.states()).toMatchObject({ a: "failed", b: "queued", d: "queued" });
});

it("a failure in the candidate lane ends the stage at once, marked on that assignment", async () => {
  const f = fixture([task("a", ["a.txt"]), task("b", ["b.txt"], ["a"])], {
    fail: ["a"],
  });
  await expect(f.run()).rejects.toThrow("terminal a");
  expect(f.states()).toEqual({ a: "failed", b: "queued" });
  expect(f.attempts.map((a) => a.id)).toEqual(["a"]);
});

it("a plan revision changes the assignments that have not started: a dropped one never starts, a rewritten one runs as rewritten, an added one is scheduled", async () => {
  const f = fixture([
    task("a", ["src/a.ts"]),
    task("b", ["src/b.ts"], ["a"]),
    task("c", ["src/c.ts"], ["a"]),
    task("d", ["src/d.ts"], ["c"]),
  ]);
  const held = gate();
  f.gates.set("a", held.closed);
  const running = f.run();
  await settle();
  expect(f.states()).toMatchObject({ a: "running", c: "queued" });
  const note = f.live.routing.route?.revise(
    {
      drop: ["d"],
      add: [
        { ...task("c", ["src/c2.ts"], ["a"]), title: "C rewritten" },
        task("e", ["src/e.ts"], ["c"]),
      ],
    },
    3,
  );
  expect(note).toBe(
    "Assignments dropped: d. Assignments rewritten: c. Assignments added: e.",
  );
  expect(f.live.run.tasks).toEqual([
    { id: "a", title: "A", after: [], state: "running" },
    { id: "b", title: "B", after: ["a"], state: "queued" },
    {
      id: "c",
      title: "C rewritten",
      after: ["a"],
      state: "queued",
      revision: 3,
    },
    { id: "d", title: "D", after: ["c"], state: "superseded", revision: 3 },
    { id: "e", title: "E", after: ["c"], state: "queued", revision: 3 },
  ]);
  // What already started stays as it is.
  expect(() =>
    f.live.routing.route?.revise({ drop: ["a"], add: [] }, 4),
  ).toThrow(InvalidDecision);
  held.open();
  await running;
  expect(f.states()).toEqual({
    a: "completed",
    b: "completed",
    c: "completed",
    d: "superseded",
    e: "completed",
  });
  expect(f.attempts.map((a) => a.id).sort()).toEqual(["a", "b", "c", "e"]);
  expect(f.attempts.find((a) => a.id === "c")?.writes).toEqual(["src/c2.ts"]);
  expect(f.attempts.find((a) => a.id === "e")?.prompt).toContain("Do e");
  // The route exists only while assignments are scheduled.
  expect(f.live.routing.route).toBeUndefined();
});

it("an assignment added while others run side by side starts without waiting for one of them to end", async () => {
  const f = fixture([task("a", ["src/a.ts"]), task("b", ["src/b.ts"])], {});
  const a = gate(),
    b = gate();
  f.gates.set("a", a.closed);
  f.gates.set("b", b.closed);
  const running = f.run();
  await settle();
  await settle();
  expect(f.states()).toEqual({ a: "running", b: "running" });
  f.live.routing.route?.revise(
    { drop: [], add: [task("e", ["src/e.ts"]), task("g", ["src/a.ts"])] },
    1,
  );
  await settle();
  await settle();
  // e runs beside them; g would write what a owns, so it waits for a.
  expect(f.states()).toMatchObject({ e: "completed", g: "queued" });
  a.open();
  b.open();
  await running;
  expect(f.states()).toEqual({
    a: "completed",
    b: "completed",
    e: "completed",
    g: "completed",
  });
});

it("48-char task continuations keep canonical assignmentId and task.reads, and zero-edit children acquire repo mutation lease", async () => {
  const longId = `a${"b".repeat(47)}`;
  expect(longId).toHaveLength(48);
  const t = {
    ...task(longId, ["src/long.ts"]),
    reads: [{ path: "AGENTS.md", reason: "House rules" }],
  };
  const sibling = task("sibling", ["src/sib.ts"]);
  const f = fixture([t, sibling]);
  const mutateCalls: string[] = [];
  (f.live.delivery as Record<string, unknown>).resources = {
    mutate: async (
      repo: string,
      _signal: AbortSignal,
      op: () => Promise<unknown>,
    ) => {
      mutateCalls.push(repo);
      return op();
    },
  };
  (f.live.delivery as { view: Record<string, unknown> }).view.binding = {
    target: { repository: "/controlled/repo" },
  };
  // Zero-edit sibling returns null from commit -> must acquire delivery.resources.mutate!
  const stack = createWorkflowStack({
    cwd: "/controlled/checkout",
    root: "/controlled/state",
    o: { owner: { state: "idle" }, secrets: () => [] },
  });
  stack.store.save = () => {};
  stack.store.assertRunning = () => {};
  const captured: { id: string; stepLabel?: string; reads: unknown[] }[] = [];
  f.live.routing.planned = {
    tasks: [t, sibling],
    required: [],
    documents: [],
    supportingReads: [],
  };
  stack.verifier.checkAssignment = f.verifier.checkAssignment;
  stack.verifier.runAssignment = async (_l, cwd, _p, _s, lifecycle) => {
    await lifecycle.continueWork({
      revision: 1,
      reason: "partial",
      priorSteps: [],
      summary: "half done",
    });
    await lifecycle.postCheck?.();
    expect(cwd).toBeTruthy();
  };
  stack.verifier.editAttempt = async (
    live,
    cwd,
    _p,
    id,
    _prompt,
    _writes,
    kind = "implementation",
    _ro,
    stepLabel,
  ) => {
    const reader = await stack.research.reader(live, cwd, id, kind);
    captured.push({ id, stepLabel, reads: [...(reader.named.reads ?? [])] });
    return { id: `${stepLabel ?? id}-${randomUUID()}` } as never;
  };
  stack.runner.setup = async () => {};
  stack.runner.commit = async (_l, cwd) =>
    cwd.endsWith("sibling") ? null : "d".repeat(40);
  stack.runner.gitStep = (async (_l, _c, _t, body) =>
    body(
      async () => ({
        outcome: "completed",
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 0,
        text: "",
        output: "",
        truncated: false,
      }),
      async () => ({
        outcome: "completed",
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 0,
        text: "",
        output: "",
        truncated: false,
      }),
    )) as typeof stack.runner.gitStep;
  await stack.planner.assignments(
    f.live as unknown as Live,
    CANDIDATE,
    f.live.proposal as unknown as WorkflowProposal,
  );
  const longAttempt = captured.find((c) => c.id === longId);
  expect(longAttempt).toBeDefined();
  expect(longAttempt?.id).toHaveLength(48);
  expect(longAttempt?.stepLabel).toBe(`continue-${longId}-1`);
  expect(longAttempt?.reads).toEqual([
    { path: "AGENTS.md", reason: "House rules" },
  ]);
  expect(mutateCalls).toEqual(["/controlled/repo"]);
});
