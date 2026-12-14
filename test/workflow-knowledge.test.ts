/** Deterministic project knowledge checks and readonly investigation reuse.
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
import { hash } from "../src/service/private-files.ts";
import type { Live } from "../src/service/workflows/types.ts";
import {
  plan as agreement,
  plan,
  sampleTasks,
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
function fixture() {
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
  const live = {
    proposal,
    abort: new AbortController(),
    delivered: new Set<string>(["a.txt"]),
    notes: [] as string[],
    // An isolated delivery: its candidate is where knowledge is checked.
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
      scope: sampleTasks().flatMap((t) => t.writes),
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

  return {
    store,
    research,
    runner,
    knowledge,
    verifier,

    live,
    proposal,
    records,
    cwd,
    put,
  };
}

it("distinguishes Git errors, deliverable paths, and ignored paths on the actual candidate", async () => {
  git.realIgnore = true;
  const f = fixture();
  const deliverable = () =>
    f.knowledge.storeDeliverable(f.live as unknown as Live, f.cwd);
  f.put(".cadence/project.md", TABLE);
  await expect(deliverable()).rejects.toMatchObject({ code: "unavailable" });
  execFileSync("git", ["init", "-q"], { cwd: f.cwd });
  expect(await deliverable()).toBe(true);
  f.put(".gitignore", ".cadence/\n");
  expect(await deliverable()).toBe(false);
});
it("the owner checks changed knowledge anchors without a curation worker", () => {
  const f = fixture();
  f.put(".cadence/project.md", TABLE);
  f.put(".cadence/knowledge/outputs.md", TOPIC);
  const check = () =>
    f.knowledge.assertKnowledge(f.cwd, [".cadence/knowledge/outputs.md"]);
  expect(check).not.toThrow();
  f.put(".cadence/knowledge/outputs.md", TOPIC.replace("a.txt", "missing.txt"));
  expect(check).toThrow(/Knowledge/);
  expect(f.live.run.steps).toEqual([]);
});

it("a recorded investigation is given only while the files it cites read as they did, and the same question is answered from it without another worker", async () => {
  const f = fixture();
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
  // observation. The planner reads through that plan, not its own recent history.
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
