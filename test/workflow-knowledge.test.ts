/** The delivery's knowledge step: one curating assignment per delivery, a store
 * that must pass its checks, and what each worker is given to read first.
 * Control flow over real files; no Git, service or provider. */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  type WorkflowProposal,
  workflowPlanInput,
} from "../src/service/contracts/workflow.ts";
import { INVESTIGATIONS, questionKey } from "../src/service/investigations.ts";
import { KNOWLEDGE_STORE } from "../src/service/knowledge-store.ts";
import { hash } from "../src/service/private-files.ts";
import { AttemptFailure } from "../src/service/workflow-controller.ts";
import type { Live } from "../src/service/workflows/types.ts";
import {
  plan as agreement,
  stagedPlan as plan,
} from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

const git = vi.hoisted(() => ({
  ignored: false,
  realIgnore: false,
  head: "1".repeat(40),
  checkIgnoreCwds: [] as string[],
}));
vi.mock("../src/service/workflow-git.ts", async (original) => {
  const real =
    await original<typeof import("../src/service/workflow-git.ts")>();
  return {
    ...real,
    gitHead: async () => git.head,
    gitRun: async (cwd: string, args: string[]) => {
      if (args[0] === "check-ignore") {
        git.checkIgnoreCwds.push(cwd);
        if (git.realIgnore) return real.gitRun(cwd, args);
      }
      return {
        code: args[0] === "check-ignore" ? (git.ignored ? 0 : 1) : 0,
        stdout: "",
      };
    },
  };
});
afterEach(() => {
  git.ignored = false;
  git.realIgnore = false;
  git.head = "1".repeat(40);
  git.checkIgnoreCwds.length = 0;
});

const TABLE = `# Project knowledge\n\n## Routes\n\n- \`a.txt\` -> \`.cadence/knowledge/outputs.md#Files\` — what the outputs hold\n`;
const TOPIC = `# Outputs\n\n## Files\n\n### Each output names itself\nKind: contract\nWhy: the check reads it back.\nAnchors: \`a.txt\`\n`;
function fixture(curate: (put: (path: string, text: string) => void) => void) {
  const cwd = mkdtempSync(join(tmpdir(), "workflow-knowledge-"));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  };
  put("a.txt", "implemented a.txt\n");
  const definition = plan();
  const proposal = {
    plan: definition,
    model: {},
  } as unknown as WorkflowProposal;
  const records = new Map<string, unknown>();
  const prompts: {
    id: string;
    prompt: string;
    paths: string[];
    kind: string;
  }[] = [];
  const live = {
    proposal,
    abort: new AbortController(),
    delivered: new Set<string>(["a.txt"]),
    notes: [] as string[],
    // An isolated delivery: its candidate is where knowledge is curated.
    delivery: { view: { worktreeRoot: cwd } } as
      | { view: { worktreeRoot: string } }
      | undefined,
    ...livePhases(),
    run: {
      id: randomUUID(),
      status: "running",
      phase: "verifying",
      steps: [] as { id: string }[],
      revision: 0,
      scope: undefined as string[] | undefined,
      deviations: undefined,
      verification: undefined,
    },
  };
  const { store, research, runner, knowledge, verifier } = createWorkflowStack({
    cwd,
    root: join(cwd, ".state"),
    o: {
      owner: { state: "idle", lease: { assert() {} } },
      secrets: () => [],
      coordination: {
        files: {
          read: (p: string) =>
            records.has(p)
              ? { bytes: Buffer.from(JSON.stringify(records.get(p))) }
              : null,
          create: (p: string, body: string) => {
            if (records.has(p)) throw new Error("exists");
            records.set(p, JSON.parse(body));
          },
          replace: (p: string, _expected: unknown, body: string) => {
            records.set(p, JSON.parse(body));
          },
        },
      },
    },
  });
  store.save = () => {};
  store.assertRunning = () => {};
  runner.evidence = () => "native evidence";
  store.write = (p: string, v: unknown) => {
    records.set(p, v);
    return {} as never;
  };
  const assignmentPort = {
    runAssignment: async (
      _l: Live,
      _c: string,
      _p: WorkflowProposal,
      _stage: string,
      lifecycle: { initial(): Promise<void>; postCheck?(): Promise<void> },
    ) => {
      await lifecycle.initial();
      await lifecycle.postCheck?.();
    },
    editAttempt: async (
      _l: Live,
      _c: string,
      _p: WorkflowProposal,
      id: string,
      prompt: string,
      paths: string[],
      kind = "implementation",
    ) => {
      prompts.push({ id, prompt, paths: [...paths], kind });
      curate((path, text) => {
        put(path, text);
        live.delivered.add(path);
      });
      const step = { id: `${id}-${randomUUID()}` };
      live.run.steps.push(step);
      return step as never;
    },
  };
  const learn = () =>
    knowledge.learn(live as unknown as Live, cwd, proposal, assignmentPort);
  return {
    store,
    research,
    runner,
    knowledge,
    verifier,
    learn,
    live,
    proposal,
    records,
    prompts,
    cwd,
    put,
  };
}

it("every delivery of a current agreement curates the store; the first one is asked to create the route table", async () => {
  const f = fixture((put) => {
    put(KNOWLEDGE_STORE.index, TABLE);
    put(`${KNOWLEDGE_STORE.topics}/outputs.md`, TOPIC);
  });
  await f.learn();
  expect(f.prompts).toHaveLength(1);
  expect(f.prompts[0]).toMatchObject({
    id: "project-knowledge",
    kind: "knowledge",
    // No document was named: the store alone is in scope.
    paths: [".cadence/project.md", ".cadence/knowledge"],
  });
  expect(f.prompts[0].prompt).toContain("There is no route table yet");
  expect(f.prompts[0].prompt).toContain(
    "Final candidate checks and independent review are pending",
  );
  expect(f.live.knowledge.done).toBe(true);
  // From now on the store belongs to what this run commits and reviews.
  expect(f.store.scope(f.live as unknown as Live, f.proposal)).toEqual([
    "a.txt",
    "b.txt",
    ".cadence/project.md",
    ".cadence/knowledge",
  ]);
});

it("a store the curator leaves over budget or with a broken reference fails its own step, so recovery corrects it before anything is verified", async () => {
  const oversized = fixture((put) => {
    put(KNOWLEDGE_STORE.index, TABLE);
    put(
      `${KNOWLEDGE_STORE.topics}/outputs.md`,
      `${TOPIC}\n${"x".repeat(KNOWLEDGE_STORE.topicBytes)}\n`,
    );
  });
  const failed = oversized.learn();
  await expect(failed).rejects.toBeInstanceOf(AttemptFailure);
  await failed.catch((error: AttemptFailure) => {
    expect(error.steps).toEqual([oversized.live.run.steps[0].id]);
    expect(error.message).toContain("does not pass its checks");
    expect(error.message).toContain("budget");
  });
  expect(oversized.live.knowledge.done).toBeUndefined();

  const dangling = fixture((put) => {
    put(KNOWLEDGE_STORE.index, TABLE);
    put(
      `${KNOWLEDGE_STORE.topics}/outputs.md`,
      TOPIC.replace("`a.txt`", "`a.txt#noSuchSymbol`"),
    );
  });
  await expect(dangling.learn()).rejects.toThrow(
    "a.txt#noSuchSymbol does not resolve",
  );
});

it("distinguishes Git errors, deliverable paths, and ignored paths on the actual candidate", async () => {
  git.realIgnore = true;
  const f = fixture(() => {});
  f.proposal.plan.documents = ["docs/guide.md"];
  await expect(f.learn()).rejects.toMatchObject({ code: "unavailable" });
  expect(f.prompts).toEqual([]);
  execFileSync("git", ["init", "-q"], { cwd: f.cwd });
  await f.learn();
  expect(f.prompts[0].paths).toContain(".cadence/project.md");
  f.put(".gitignore", ".cadence/\n");
  await f.learn();
  expect(f.prompts[1].paths).toEqual(["docs/guide.md"]);
});

it("a delivery that cannot carry the store says so and maintains only the documents the agreement named", async () => {
  // Nothing named and the store ignored by Git: no curating step at all.
  git.ignored = true;
  const silent = fixture(() => {});
  await silent.learn();
  expect(silent.prompts).toEqual([]);
  expect(silent.live.knowledge.done).toBeUndefined();
  expect(silent.live.notes.join(" ")).toContain(
    "Project knowledge was not maintained in this delivery",
  );
  // An ignored store and a named document: the named document only.
  const named = fixture(() => {});
  named.proposal.plan.documents = ["docs/guide.md"];
  await named.learn();
  expect(named.prompts[0].paths).toEqual(["docs/guide.md"]);
  expect(named.prompts[0].prompt).toContain("not maintained in this delivery");
  expect(
    named.store.scope(named.live as unknown as Live, named.proposal),
  ).not.toContain(".cadence/project.md");
  // A direct working-copy delivery edits in place: ignored or not, it can.
  const direct = fixture((put) => put(KNOWLEDGE_STORE.index, TABLE));
  direct.live.delivery = undefined;
  direct.put(`${KNOWLEDGE_STORE.topics}/outputs.md`, TOPIC);
  await direct.learn();
  expect(direct.live.knowledge.managed).toBe(true);
});

it("the curator is given what failed along the way, and each worker what the agreement names for it", async () => {
  const f = fixture((put) => put(KNOWLEDGE_STORE.index, TABLE));
  f.put(KNOWLEDGE_STORE.index, TABLE);
  f.put(`${KNOWLEDGE_STORE.topics}/outputs.md`, TOPIC);
  f.live.run.revision = 1;
  f.records.set(
    join(f.store.root, "runs", f.live.run.id, "revisions", "1.json"),
    {
      revision: 1,
      stage: "assignment a",
      failure: "the output lacked its trailing newline",
      decision: {
        level: "repair",
        cause: "the writer trimmed the text",
        strategy: "write the text unchanged",
      },
    },
  );
  await f.learn();
  const prompt = f.prompts[0].prompt;
  expect(prompt).toContain("the output lacked its trailing newline");
  expect(prompt).toContain("write the text unchanged");
  // a.txt was changed by this delivery, so the entry about it is rechecked.
  expect(prompt).toContain('outputs.md "Each output names itself"');
  expect(prompt).not.toContain("There is no route table yet");

  // A recorded investigation the agreement names is resolved from its record.
  const investigation = randomUUID(),
    researchRun = randomUUID(),
    step = `research-1-${randomUUID()}`;
  f.records.set(join(f.store.root, "investigations", `${investigation}.json`), {
    run: researchRun,
    step,
    question: "Where are outputs written?",
    commit: "2".repeat(40),
    at: Date.now(),
  });
  f.records.set(
    join(f.store.root, "runs", researchRun, "results", `${hash(step)}.json`),
    { result: { text: "Outputs are written by write.ts." } },
  );
  f.proposal.plan.tasks[0].reads = [
    {
      path: ".cadence/knowledge/outputs.md",
      section: "Files",
      reason: "Contract",
    },
    { research: investigation, reason: "Where to edit" },
    { research: randomUUID(), reason: "Never recorded" },
  ];
  f.proposal.plan.reviewReads = [{ path: "AGENTS.md", reason: "Rules" }];
  const worker = await f.research.reader(
    f.live as unknown as Live,
    f.cwd,
    "a",
    "implementation",
  );
  expect(worker.writes).toEqual(["a.txt"]);
  expect(worker.named.reads).toHaveLength(3);
  expect(worker.named.extra).toHaveLength(2);
  const extra = worker.named.extra!;
  // Named but never recorded: the worker is told, not left guessing.
  expect(extra[1]).toMatchObject({
    reason: "Recorded investigation, named by the agreement: Never recorded",
    body: expect.stringContaining("No investigation is recorded"),
  });
  expect(extra[0]).toMatchObject({
    label: `investigation ${investigation}`,
    reason: "Recorded investigation, named by the agreement: Where to edit",
  });
  expect(extra[0].body).toContain("Outputs are written by write.ts.");
  expect(extra[0].body).toContain("Where are outputs written?");
  // The checkout moved since it was recorded: it says so.
  expect(extra[0].body).toContain("the checkout has changed since");
  const review = await f.research.reader(
    f.live as unknown as Live,
    f.cwd,
    "review-x",
    "review",
  );
  expect(review.named.reads).toEqual([{ path: "AGENTS.md", reason: "Rules" }]);
  expect(review.writes).toContain("b.txt");
  // A repair or a diagnosis gets no assignment list, only routes and discovery.
  expect(
    (
      await f.research.reader(
        f.live as unknown as Live,
        f.cwd,
        "repair-1",
        "implementation",
      )
    ).named.reads,
  ).toEqual([]);
});

it("the store's usage is counted once per delivery and decides what the curator looks over; what workers proposed reaches it as unverified", async () => {
  const stored = (put: (path: string, text: string) => void) => {
    put(KNOWLEDGE_STORE.index, TABLE);
    put(`${KNOWLEDGE_STORE.topics}/outputs.md`, TOPIC);
  };
  const label = ".cadence/knowledge/outputs.md#Files";
  const f = fixture(stored);
  stored(f.put);
  const use = join(f.store.root, "knowledge-use.json");
  f.live.routing.routed = new Set([label]);
  f.live.knowledge.lessons = [
    { from: "a", text: "write.ts must not trim: outputs end with a newline" },
  ];
  await f.learn();
  expect(f.records.get(use)).toEqual({
    deliveries: 1,
    routes: { [label]: { first: 1, used: 1 } },
    topics: { ".cadence/knowledge/outputs.md": { reviewed: 1 } },
  });
  const prompt = f.prompts[0].prompt;
  expect(prompt).toContain(
    "Also look over .cadence/knowledge/outputs.md, which has gone longest without a check",
  );
  expect(prompt).toContain("unverified proposals");
  expect(prompt).toContain(
    "- (a) write.ts must not trim: outputs end with a newline",
  );
  expect(prompt).not.toContain("No worker of the last");

  // Many deliveries later nothing has been routed there: the curator is told.
  const idle = fixture(stored);
  stored(idle.put);
  idle.records.set(join(idle.store.root, "knowledge-use.json"), {
    deliveries: 20,
    routes: { [label]: { first: 3, used: 9 } },
    topics: { ".cadence/knowledge/outputs.md": { reviewed: 20 } },
  });
  await idle.learn();
  expect(idle.prompts[0].prompt).toContain(
    `No worker of the last 8 deliveries was routed to these; keep one only if it still earns its place: ${label}`,
  );
  expect(
    idle.records.get(join(idle.store.root, "knowledge-use.json")),
  ).toMatchObject({ deliveries: 21, routes: { [label]: { used: 9 } } });

  // A record that cannot be read is left exactly as it is and said to be so.
  const broken = fixture(stored);
  stored(broken.put);
  const damaged = { deliveries: "many" };
  broken.records.set(join(broken.store.root, "knowledge-use.json"), damaged);
  await broken.learn();
  expect(
    broken.records.get(join(broken.store.root, "knowledge-use.json")),
  ).toBe(damaged);
  expect(broken.live.notes.join(" ")).toContain(
    "usage record could not be read or kept",
  );
  expect(broken.prompts[0].prompt).toContain("Also look over");
  expect(broken.live.knowledge.done).toBe(true);
});

it("a recorded investigation is given only while the files it cites read as they did, and the same question is answered from it without another worker", async () => {
  const f = fixture(() => {});
  const digest = (text: string) =>
    createHash("sha256").update(text).digest("hex");
  const id = randomUUID(),
    run = randomUUID(),
    step = `research-1-${randomUUID()}`;
  const record = {
    run,
    step,
    question: "Where are outputs written?",
    commit: "2".repeat(40),
    at: Date.now() - 1000,
    files: [{ path: "a.txt", digest: digest("implemented a.txt\n") }],
  };
  f.records.set(join(f.store.root, "investigations", `${id}.json`), record);
  f.records.set(
    join(f.store.root, "runs", run, "results", `${hash(step)}.json`),
    { result: { text: "Outputs are written by write.ts into a.txt." } },
  );
  f.records.set(
    join(
      f.store.root,
      "investigations",
      "questions",
      `${questionKey(record.question, undefined)}.json`,
    ),
    { id },
  );
  // The checkout moved, but what the answer rests on did not: no caution.
  expect(f.research.investigationSummary(id)).toMatchObject({
    sources: record.files,
    answer: expect.stringContaining("write.ts"),
  });
  const current = await f.research.investigation(id, f.cwd);
  expect(current).toContain("Outputs are written by write.ts");
  expect(current).not.toContain("changed since");
  expect(
    f.research.answered(" Where are  outputs written? ", undefined),
  ).toEqual({
    id,
    record: {
      ...record,
      answer: "Outputs are written by write.ts into a.txt.",
    },
  });
  // The same new-agreement decoder used for publication binds the original
  // observation. Stage 2 reads through that plan, not its own recent history.
  const { investigations: _omitted, ...draft } = agreement();
  f.proposal.plan = workflowPlanInput(draft, { current: [id] });
  const planning = () =>
    f.research.reader(
      f.live as unknown as Live,
      f.cwd,
      "route-planner",
      "planning",
    );
  expect((await planning()).named.extra).toEqual([
    expect.objectContaining({
      label: `investigation ${id}`,
      body: "Question: Where are outputs written?\nOutputs are written by write.ts into a.txt.",
    }),
  ]);
  // Another question, or the same one about other directories, is not it.
  expect(f.research.answered("Where are inputs read?", undefined)).toBeNull();
  expect(f.research.answered(record.question, ["src"])).toBeNull();
  // Too old to be given again without a look.
  f.records.set(join(f.store.root, "investigations", `${id}.json`), {
    ...record,
    at: Date.now() - INVESTIGATIONS.reuseMs - 1000,
  });
  for (const files of [record.files, []]) {
    f.records.set(join(f.store.root, "investigations", `${id}.json`), {
      ...record,
      at: Date.now() - INVESTIGATIONS.reuseMs - 1000,
      files,
    });
    const old = await f.research.investigation(id, f.cwd);
    expect(old).toContain("original observation has expired");
    expect(old).not.toContain("write.ts");
  }
  expect(f.research.answered(record.question, undefined)).toBeNull();
  f.records.set(join(f.store.root, "investigations", `${id}.json`), record);
  // An answer that cites nothing cannot be checked, so it is asked again.
  f.records.set(join(f.store.root, "investigations", `${id}.json`), {
    ...record,
    files: [],
  });
  expect(f.research.answered(record.question, undefined)).toBeNull();
  f.records.set(join(f.store.root, "investigations", `${id}.json`), record);
  // The cited file changed: a worker gets a pointer, not the stale answer.
  f.put("a.txt", "rewritten\n");
  expect(f.research.investigationSummary(id)).not.toHaveProperty("answer");
  const stale = await f.research.investigation(id, f.cwd);
  expect(stale).toContain("out of date: a.txt changed since it was made");
  expect(stale).toContain("Where are outputs written?");
  expect(stale).not.toContain("write.ts");
  expect((await planning()).named.extra?.[0].body).toBe(stale);
  expect(f.research.answered(record.question, undefined)).toBeNull();
});

it("lessons a worker proposes in its report are kept for the curator, from blocked attempts too, up to a bound", async () => {
  const f = fixture(() => {});
  const reports = [
    { status: "completed", summary: "done", lessons: ["first", "second"] },
    { status: "blocked", summary: "stuck", lessons: ["a trap"] },
    { status: "completed", summary: "done" },
  ];
  f.runner.attemptResult = () => {};
  f.runner.worker = async () => ({
    result: {} as never,
    step: { id: randomUUID(), status: "completed", text: "" } as never,
    report: reports.shift() as never,
  });
  await f.runner.implementation(
    f.live as unknown as Live,
    f.cwd,
    "a",
    "Do a",
    {} as never,
  );
  await expect(
    f.runner.implementation(
      f.live as unknown as Live,
      f.cwd,
      "b",
      "Do b",
      {} as never,
    ),
  ).rejects.toBeInstanceOf(AttemptFailure);
  await f.runner.implementation(
    f.live as unknown as Live,
    f.cwd,
    "c",
    "Do c",
    {} as never,
  );
  expect(f.live.knowledge.lessons).toEqual([
    { from: "a", text: "first" },
    { from: "a", text: "second" },
    { from: "b", text: "a trap" },
  ]);
  reports.push({
    status: "completed",
    summary: "done",
    lessons: Array.from({ length: 5 }, (_, n) => `more ${n}`),
  });
  f.live.knowledge.lessons = Array.from({ length: 30 }, (_, n) => ({
    from: "x",
    text: `earlier ${n}`,
  }));
  await f.runner.implementation(
    f.live as unknown as Live,
    f.cwd,
    "d",
    "Do d",
    {} as never,
  );
  expect(f.live.knowledge.lessons).toHaveLength(32);
});

it("Stage 6 knowledge curation checks worktree gitignore, escalates stalled continuations, locks scope, and cites latest knowledge step", async () => {
  const f = fixture(() => {});
  const worktreeCwd = mkdtempSync(join(tmpdir(), "workflow-knowledge-wt-"));
  mkdirSync(join(worktreeCwd, ".cadence", "knowledge"), { recursive: true });
  writeFileSync(join(worktreeCwd, "a.txt"), "implemented\n");
  f.live.delivery = { view: { worktreeRoot: worktreeCwd } };
  f.live.verification.c0Checks = {
    candidate: "1".repeat(40),
    tree: "2".repeat(40),
    source: "src",
    revision: 0,
    scope: ["a.txt"],
    steps: [
      {
        id: "check-1",
        kind: "check",
        status: "completed",
        text: "",
        exitCode: 0,
        truncated: false,
      },
    ],
    expected: 1,
    waived: new Set(),
  };
  // Use real verifier.runAssignment + AssignmentRunner, mocking only worker execution & scoped.
  const seenWork: {
    id: string;
    stepLabel?: string;
    prompt: string;
    allowed: string[];
  }[] = [];
  const diagDecisions: string[] = [];
  let attempt = 0;
  let triedSrcWiden = false;
  let diagCalls = 0;
  f.verifier.editAttempt = async (
    _l,
    _c,
    _p,
    id,
    prompt,
    allowed,
    kind = "knowledge",
    _ro,
    stepLabel,
  ) => {
    seenWork.push({ id, stepLabel, prompt, allowed: [...allowed] });
    attempt++;
    return await f.runner.implementation(
      f.live as unknown as Live,
      worktreeCwd,
      id,
      prompt,
      {} as never,
      kind,
      stepLabel,
    );
  };
  f.runner.attemptResult = () => {};
  f.runner.worker = async (
    _l,
    _c,
    id,
    prompt,
    _ro,
    _v,
    _r,
    kind,
    stepLabel,
  ) => {
    const step = {
      id: `${stepLabel ?? id}-${randomUUID()}`,
      kind,
      status: "completed" as const,
      text: "",
      exitCode: 0,
      truncated: false,
    };
    f.live.run.steps.push(step);
    if (id === "diagnose") {
      diagCalls++;
      diagDecisions.push(prompt);
      const lastKnowledgeId = f.live.run.steps
        .filter((s) => (s as { kind?: string }).kind === "knowledge")
        .at(-1)!.id;
      if (!triedSrcWiden) {
        triedSrcWiden = true;
        return {
          result: {
            outcome: "completed",
            closed: true,
            exitCode: 0,
            signal: null,
            durationMs: 1,
            truncated: false,
            output: "",
            text: JSON.stringify({
              action: "continue",
              level: "replan",
              cause: "Try widening into src",
              evidence: [lastKnowledgeId],
              strategy: "Edit src/a.ts",
              work: [
                {
                  title: "Edit src",
                  instructions: "Edit src",
                  writes: ["src/a.ts"],
                },
              ],
              scope: ["src/a.ts"],
            }),
          },
          step: step as never,
          report: null,
        };
      }
      const floorMatch = /Least level for this decision: (\w+)/u.exec(prompt);
      const level = (floorMatch?.[1] ?? "repair") as
        | "repair"
        | "replan"
        | "deviate";
      return {
        result: {
          outcome: "completed",
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 1,
          truncated: false,
          output: "",
          text: JSON.stringify({
            action: "continue",
            level,
            cause: "Still stalled",
            evidence: [lastKnowledgeId],
            strategy: `Try ${level}`,
            work: [],
            ...(level === "deviate"
              ? {
                  deviation: {
                    item: "knowledge",
                    reason: "stalled",
                    delivered: "none",
                  },
                }
              : {}),
          }),
        },
        step: step as never,
        report: null,
      };
    }
    return {
      result: {
        outcome: "completed",
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        truncated: false,
        output: "",
        text: "",
      },
      step: step as never,
      report: { status: "partial", summary: "x".repeat(6000) } as never,
    };
  };
  await expect(
    f.knowledge.learn(
      f.live as unknown as Live,
      worktreeCwd,
      f.proposal,
      f.verifier,
    ),
  ).rejects.toThrow(
    /No new evidence or strategy for project knowledge at any level/u,
  );
  // storeDeliverable checked the isolated worktree cwd, not this.store.cwd.
  expect(git.checkIgnoreCwds).toContain(worktreeCwd);
  // Widening into src/ was refused by Stage 6 locked knowledge scope.
  expect(
    diagDecisions.some((p) =>
      p.includes("Stage 6 knowledge curation cannot widen write scope"),
    ),
  ).toBe(true);
  // Continuations stayed within PROMPT_BYTES, omitted the zero-edit hint, and escalated instead of looping.
  expect(attempt).toBeLessThanOrEqual(8);
  expect(diagCalls).toBeLessThanOrEqual(8);
  const cont = seenWork.find((w) =>
    w.stepLabel?.startsWith("project-knowledge-"),
  );
  expect(cont).toBeDefined();
  expect(cont?.id).toBe("project-knowledge");
  expect(Buffer.byteLength(cont!.prompt)).toBeLessThanOrEqual(32768);
  expect(cont?.prompt).not.toContain("make zero edits");
});
