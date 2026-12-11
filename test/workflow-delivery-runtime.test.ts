/** Real adaptive owner + delivery controller; controlled Git/worker/native ports.
 * Resource ownership, Git identity and residue have separate real-Git fixtures. */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import type { ExecutionContext } from "../src/service/contracts/models.ts";
import {
  decodeDeliveryObservation,
  type WorkflowProposal,
  type WorkflowRun,
} from "../src/service/contracts/workflow.ts";
import { HostCapacity } from "../src/service/host-capacity.ts";
import { LandingLog, laneKey, MergeQueue } from "../src/service/merge-queue.ts";
import { hash } from "../src/service/private-files.ts";
import type { RepositoryCoordination } from "../src/service/repository-coordination.ts";
import {
  RunEnvironment,
  temporaryEnvironment,
} from "../src/service/run-environment.ts";
import {
  deliveryObservation,
  WorkflowDelivery,
} from "../src/service/workflow-delivery.ts";
import {
  reviewReport,
  WorkflowTranscript,
} from "../src/service/workflow-report.ts";
import {
  HEAVY_PRE_REVIEW_MS,
  recordCheckTiming,
} from "../src/service/workflow-triage.ts";
import { WorkflowRunner } from "../src/service/workflows/runner.ts";
import { reportStep } from "../src/service/workflows/store.ts";
import {
  type Landed,
  type Live,
  type Offer,
  OWNER_RUNTIME,
  type StepProcess,
  type Taken,
} from "../src/service/workflows/types.ts";
import type { WorkerRuntime } from "../src/worker-model.ts";
import { message } from "./helpers/capture-frames.ts";
import { stagedPlan as plan } from "./helpers/workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

const BRANCH = "refs/heads/main";
const seam = vi.hoisted(() => ({
  trees: new Map<
    string,
    {
      head: string;
      branch: string;
      detached?: boolean;
      parent?: string;
      message?: string;
      files: Map<string, string>;
      dirty: Set<string>;
    }
  >(),
  /** Branches and private refs as Git has them: the target among them. */
  refs: new Map<string, string>(),
  /** The worktree that has the target checked out; null when none does. */
  holder: null as string | null,
  /** Why the target cannot take a landing just now. */
  busy: null as string | null,
  residue: [] as string[],
  /** The target cannot be read back. */
  missing: false,
  /** What a replay leaves unmerged: both sides changed these files. */
  unmerged: [] as string[],
  /** The lines Git marked in a file it wrote both versions into. */
  marked: new Map<string, string>(),
  /** Further paths a range between two commits changed. */
  changed: [] as string[],
  /** The worktree whose non-forced checkouts fail; null when none do. */
  detachFail: null as string | null,
  /** Paths a range between two commits changed, by the range's tip. */
  memberPaths: new Map<string, string[]>(),
}));
vi.mock("../src/service/workflow-git.ts", async (original) => ({
  ...(await original<object>()),
  assertWorktree: async () => {},
  assertRepository: () => {},
  assertCommittedScope: async () => {},
  assertWorkflowCommit: async () => [],
  assertWorkflowScope: async (cwd: string, allowed: string[]) => {
    const dirty = [...seam.trees.get(cwd)!.dirty];
    if (dirty.some((p) => !allowed.includes(p)))
      throw new Error("outside scope");
    return dirty;
  },
  changedPaths: async (cwd: string) => [...seam.trees.get(cwd)!.dirty],
  assertCandidate: async (cwd: string, oid: string) => {
    const tree = seam.trees.get(cwd)!;
    if (tree.head !== oid || tree.dirty.size)
      throw new Error("candidate changed");
  },
  gitHead: async (cwd: string) => seam.trees.get(cwd)!.head,
  gitText: async (cwd: string, args: string[]) => {
    if (args[0] === "symbolic-ref") return seam.trees.get(cwd)!.branch;
    if (args[0] === "show" && args.includes("--format=%P"))
      return seam.trees.get(cwd)?.parent ?? "1".repeat(40);
    if (args[0] === "show" && args.includes("--format=%B"))
      return seam.trees.get(cwd)?.message ?? "";
    if (args[0] === "ls-files" && args.includes("--unmerged"))
      return seam.unmerged
        .flatMap((path) =>
          [1, 2, 3].map(
            (stage) => `100644 ${"c".repeat(40)} ${stage}\t${path}`,
          ),
        )
        .join("\0");
    if (args[0] === "log") return "abc1234 what the branch gained\n";
    if (args[0] === "diff") return "+ a changed rule\n";
    if (args[0] === "rev-parse" && args.includes("--verify")) {
      const ref = args.at(-1)!;
      if (seam.refs.has(ref)) return seam.refs.get(ref)!;
      return seam.trees.get(cwd)?.head ?? "1".repeat(40);
    }
    return "a".repeat(40);
  },
  gitRun: async (cwd: string, args: string[]) => {
    if (args[0] === "symbolic-ref" && args[1] === "-q")
      return { code: seam.trees.get(cwd)?.detached ? 1 : 0, stdout: "" };
    if (args[0] === "show-ref")
      return { code: seam.refs.has(args.at(-1)!) ? 0 : 1, stdout: "" };
    if (args[0] === "rev-parse") {
      const ref = args.at(-1)!.replace("^{commit}", "");
      return seam.refs.has(ref)
        ? { code: 0, stdout: `${seam.refs.get(ref)}\n` }
        : { code: 1, stdout: "" };
    }
    if (args[0] === "diff")
      return { code: seam.trees.get(cwd)!.dirty.size ? 1 : 0, stdout: "" };
    // Asked of the objects: this one goes onto the other without a conflict.
    if (args[0] === "merge-tree")
      return { code: 0, stdout: `${"a".repeat(40)}\0` };
    return { code: 0, stdout: "" };
  },
  sourceIdentityAsync: async (cwd: string, scope: string[]) =>
    JSON.stringify(
      scope.map((p) => [p, seam.trees.get(cwd)!.files.get(p) ?? null]),
    ),
  workingSnapshot: async (cwd: string, scope: string[]) => ({
    git: true,
    paths: new Map(
      scope.map((p) => [p, seam.trees.get(cwd)!.files.get(p) ?? null]),
    ),
  }),
  committedPaths: async (_cwd: string, _from: string, to: string) =>
    seam.memberPaths.get(to) ?? ["a.txt", ...seam.changed],
  worktreeResidue: async () => seam.residue,
}));
vi.mock("../src/service/workflow-landing.ts", async (original) => ({
  ...(await original<object>()),
  observeTarget: async (_cwd: string, branch: string) => {
    if (seam.missing) throw new Error("unreadable");
    return {
      head: seam.refs.get(branch) ?? null,
      holder: seam.holder,
      busy: seam.busy,
    };
  },
  uncommitted: async (worktree: string) => [...seam.trees.get(worktree)!.dirty],
}));
afterEach(() => {
  vi.restoreAllMocks();
  seam.trees.clear();
  seam.refs.clear();
  seam.holder = null;
  seam.busy = null;
  seam.missing = false;
  seam.unmerged = [];
  seam.marked.clear();
  seam.changed = [];
  seam.detachFail = null;
  seam.memberPaths.clear();
});

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(
  mode = "pass",
  shared?: {
    diagnoseAtFloor?: boolean;
    reviewReply?: (
      live: Live,
      cwd: string,
      prompt: string,
    ) => string | { message: string; submission: string } | undefined;
    gate?: CheckoutGate;
    queue?: MergeQueue<Offer, Taken>;
    landings?: LandingLog<Landed>;
  },
) {
  const root = resolve("/controlled-delivery-fixture"),
    base = "1".repeat(40),
    id = randomUUID(),
    epoch = randomUUID();
  const execution: ExecutionContext = {
    cwd: root,
    checkoutRoot: root,
    model: null,
    version: {
      epoch,
      accessGeneration: 1,
      configRev: 1,
      catalogId: randomUUID(),
    },
  };
  const d = deliveryObservation(
    {
      policy: "task-branch-v3",
      target: {
        checkoutRoot: root,
        repository: resolve("/controlled-repository"),
        repositoryIdentity: "a".repeat(64),
        branch: BRANCH,
        head: base,
      },
    },
    resolve("/controlled-worktrees"),
    id,
    "controlled",
  );
  const definition = plan();
  definition.tasks = [definition.tasks[0]];
  definition.documents = ["knowledge.md"];
  if (mode === "baseline-scope")
    definition.baselineChecks = [{ name: "baseline", command: "verify" }];
  // `target` is retained data from earlier agreements and decides nothing.
  if (mode === "tiers")
    definition.checks = [
      { name: "unit", command: "bun test", tier: "fast", target: "run" },
      {
        name: "browser",
        command: "bun run e2e",
        tier: "heavy",
        target: "skip",
      },
    ];
  const p: WorkflowProposal = {
    id: randomUUID(),
    epoch,
    cwd: root,
    checkoutRoot: root,
    digest: "d".repeat(64),
    observation: "a".repeat(64),
    model: execution.version,
    plan: definition,
    delivery: d.binding,
  };
  const run: WorkflowRun = {
    id,
    epoch,
    goal: p.plan.goal,
    status: "running",
    phase: "implementing",
    steps: [],
    revision: 0,
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
    execution,
    delivery: d,
  };
  const records = new Map<string, unknown>(),
    events: string[] = [],
    workspaces: string[] = [];
  const resources = {
    mutate: async (
      _repo: string,
      signal: AbortSignal,
      work: () => Promise<unknown>,
    ) => {
      if (signal.aborted) throw new Error("canceled");
      return work();
    },
    reserveWorkspace: () => randomUUID(),
    confirmWorkspace() {},
    assertWorkspace() {},
    release() {},
    finish() {},
  } as unknown as RepositoryCoordination;
  const delivery = new WorkflowDelivery(d, resources, () => {}, {
    recordCheckpoints: (entries) => {
      records.set(
        resolve("/controlled-records", "runs", id, "checkpoints.json"),
        {
          checkpoints: entries,
        },
      );
    },
  });
  vi.spyOn(delivery, "prepareHome").mockImplementation(() => {});
  const cleanup = vi.spyOn(delivery, "cleanup");
  const owner = { state: "idle" as const, lease: { assert() {} } };
  const gate = shared?.gate ?? new CheckoutGate(owner);
  const live = {
    run,
    execution,
    proposal: p,
    abort: new AbortController(),
    delivered: new Set<string>(),
    notes: [] as string[],
    delivery,
    ...livePhases({
      knowledge: { wrote: false },
      landing: { landed: 0 },
    }),
  } as unknown as Live;
  let serial = 2,
    implementations = 0,
    candidateChecks = 0,
    reviews = 0,
    reconciles = 0;
  const prompts: string[] = [];
  const oid = () => (serial++).toString(16).padStart(40, "0");
  const ok = {
    outcome: "completed" as const,
    closed: true,
    exitCode: 0,
    signal: null,
    durationMs: 0,
    text: "",
    output: "controlled native evidence",
    truncated: false,
  };
  // The target branch at the baseline, checked out in the user's checkout.
  seam.trees.set(root, {
    head: base,
    branch: BRANCH,
    files: new Map([["a.txt", "before"]]),
    dirty: new Set(),
  });
  seam.refs.set(BRANCH, base);
  seam.holder = root;
  const put = (cwd: string, path: string, text: string) => {
    seam.trees.get(cwd)!.files.set(path, text);
    seam.trees.get(cwd)!.dirty.add(path);
  };
  const o: Record<string, any> = {
    owner,
    gate,
    secrets: () => [],
    coordination: {
      files: {
        read: (path: string) =>
          records.has(path)
            ? { bytes: Buffer.from(JSON.stringify(records.get(path))) }
            : undefined,
        create: (path: string, body: string) => {
          records.set(path, body.startsWith("{") ? JSON.parse(body) : body);
        },
        replace: (path: string, _expected: unknown, body: string) => {
          records.set(path, body.startsWith("{") ? JSON.parse(body) : body);
        },
      },
    },
  };
  const stack = createWorkflowStack({
    cwd: root,
    root: resolve("/controlled-records"),
    active: new Map([[run.id, live]]),
    hostCapacity: new HostCapacity(),
    queue: shared?.queue ?? new MergeQueue<Offer, Taken>(),
    landings: shared?.landings ?? new LandingLog<Landed>(),
    o,
  });
  const { workflows: engine, store, runner, merge, lander } = stack;
  // What Git wrote into a conflicting file, as the seam says it did.
  merge.conflictText = (_cwd: string, path: string) =>
    seam.marked.get(path) ?? "";
  store.executionCwd = (_live: Live, cwd: string) => cwd;
  store.assertRunning = () => {
    if (live.abort.signal.aborted) throw new Error("canceled");
  };
  store.save = () => {
    expect(decodeDeliveryObservation(d)).toEqual(d);
  };
  store.write = (path: string, value: unknown) => {
    records.set(path, value);
    return {} as never;
  };
  lander.pause = async () => {
    events.push("wait");
    seam.busy = null;
  };
  runner.run = async (_live, cwd, operation, options) => {
    if ("check" in operation) {
      // Nothing is ever checked in the user's checkout.
      expect(cwd).not.toBe(root);
      candidateChecks++;
      options?.onLifecycle?.({ kind: "spawned", at: Date.now() });
      options?.onLifecycle?.({ kind: "closed", at: Date.now() });
      events.push(`check:${operation.check.name}`);
      const failed =
        (mode === "check-repair" && candidateChecks <= 3) ||
        (mode === "baseline-scope" && candidateChecks === 1);
      return {
        ...ok,
        outcome: failed ? "failed" : "completed",
        exitCode: failed ? 1 : 0,
      };
    }
    const args = operation.git;
    const tree = seam.trees.get(cwd)!;
    if (args[0] === "worktree" && args[1] === "add") {
      expect(args).toContain("--detach");
      const path = args[3];
      workspaces.push(path);
      events.push("create");
      seam.trees.set(path, {
        head: base,
        branch: "",
        detached: true,
        parent: base,
        files: new Map(seam.trees.get(root)!.files),
        dirty: new Set(),
      });
    } else if (args[0] === "update-ref") {
      if (args[1] === "-d") seam.refs.delete(args[2]);
      else if (args[1] === "--no-deref") seam.refs.set(args[2], args[3]);
      else {
        const [, ref, next, expected] = args;
        if (ref === BRANCH) {
          events.push("land:ref");
          // Somebody else's commit reaches the branch first.
          if (mode === "cas-lost" && !events.includes("lost")) {
            events.push("lost");
            seam.refs.set(BRANCH, "e".repeat(40));
          }
        }
        // Compare-and-swap: an all-zero expectation means "must not exist".
        const current = seam.refs.get(ref) ?? "0".repeat(40);
        if (expected !== undefined && current !== expected)
          return { ...ok, exitCode: 128, output: "cannot lock ref" };
        seam.refs.set(ref, next);
        if (ref === BRANCH && mode === "unknown") seam.missing = true;
      }
    } else if (args[0] === "commit") {
      events.push("commit");
      tree.parent = tree.head;
      tree.head = oid();
      const msgIdx = args.indexOf("-m");
      tree.message = msgIdx >= 0 ? args[msgIdx + 1] : "";
      tree.dirty.clear();
    } else if (args[0] === "commit-tree") {
      events.push("seal");
      const sealed = oid();
      const parentIdx = args.indexOf("-p");
      const msgIdx = args.indexOf("-m");
      tree.parent = args[parentIdx + 1];
      tree.message = msgIdx >= 0 ? args[msgIdx + 1] : "";
      return { ...ok, output: `${sealed}\n` };
    } else if (args[0] === "reset" && args[1] === "--soft") {
      tree.head = args[2];
    } else if (args[0] === "checkout") {
      // The candidate moves onto the branch's head; forced, an unfinished
      // merge there is given up.
      events.push(args.includes("--force") ? "discard" : "onto");
      if (seam.detachFail === cwd && !args.includes("--force"))
        return {
          ...ok,
          outcome: "unknown" as const,
          closed: false,
          exitCode: null,
        };
      tree.head = args.at(-1)!;
      tree.dirty.clear();
      if (args.includes("--force")) {
        seam.unmerged = [];
        seam.marked.clear();
      }
    } else if (args[0] === "cherry-pick") {
      events.push("replay");
      // The candidate's change, staged on the branch's head.
      tree.dirty.add("a.txt");
      if (mode.startsWith("conflict")) {
        seam.unmerged = ["a.txt"];
        // conflict-paths leaves a path Git could not put both versions into
        // one file: no markers to reconcile, a decision to make.
        if (mode !== "conflict-paths")
          seam.marked.set(
            "a.txt",
            "<<<<<<< HEAD\nthe branch's line\n||||||| parent of 1234567 (sources)\nthe old line\n=======\nthis delivery's line\n>>>>>>> 1234567 (sources)\n",
          );
        return { ...ok, exitCode: 1, output: "CONFLICT (content): a.txt" };
      }
    } else if (args[0] === "add" && args[1] === "-A") {
      events.push("stage");
      seam.unmerged = [];
    } else if (args[0] === "merge") {
      expect(args).toContain("--ff-only");
      expect(cwd).toBe(seam.holder);
      expect(d.acceptance?.candidate).toBe(args.at(-1));
      events.push("land:ff");
      if (tree.dirty.has("blocked.txt"))
        return { ...ok, exitCode: 1, output: "would be overwritten" };
      const candidate = seam.trees.get(d.worktreeRoot)!;
      tree.head = candidate.head;
      tree.message = candidate.message;
      tree.files = new Map(candidate.files);
      seam.refs.set(BRANCH, candidate.head);
      if (mode === "unknown") seam.missing = true;
      if (mode === "cancel-in-landing") live.abort.abort();
    } else if (args[0] === "read-tree") events.push("follow");
    else if (args[0] === "worktree" && args[1] === "remove")
      events.push("cleanup");
    else expect(args[0]).toBe("add");
    return { ...ok };
  };
  runner.worker = async (
    _live,
    cwd,
    name,
    prompt,
    readonly,
    _version,
    _roots,
    kind,
    _label,
    _checkRoute,
    onStep,
  ) => {
    expect(cwd).toBe(d.worktreeRoot);
    prompts.push(prompt);
    const step = runner.step(
      live,
      name,
      kind ?? "implementation",
      randomUUID(),
    );
    onStep?.(step);
    step.timing!.startedAt = Date.now();
    let text = "",
      report: {
        status: "completed" | "partial" | "blocked";
        summary: string;
      } | null = null;
    if (kind === "diagnosis") {
      events.push("diagnosis");
      const failed = [...run.steps]
        .reverse()
        .find((s) =>
          ["failed", "rejected", "partial", "blocked"].includes(s.status),
        )!;
      // conflict-stray's first diagnosis answers a failed repair worker, not
      // the merge itself; it brings the test the reconciliation needs.
      const strayFix =
        mode === "conflict-stray" && prompt.includes("Assignment blocked");
      text = JSON.stringify({
        action: mode === "conflict-stuck" ? "blocked" : "continue",
        ...(mode === "conflict-stuck" ? { blocker: "tool" } : {}),
        ...(mode === "conflict-replan" ||
        mode === "conflict-paths" ||
        (shared?.diagnoseAtFloor &&
          prompt.includes("Least level for this decision: replan"))
          ? { level: "replan" }
          : {}),
        cause: "controlled observed failure",
        ...(mode === "baseline-scope"
          ? { scope: ["test/fixture.ts"] }
          : strayFix
            ? { scope: ["test/stray.ts"] }
            : {}),
        evidence: [failed.id],
        strategy: `Continue from preserved evidence, revision ${(run.revision ?? 0) + 1}`,
        work:
          mode === "partial" ||
          mode === "unparseable" ||
          mode === "conflict-stuck" ||
          mode === "conflict-paths"
            ? []
            : [
                {
                  title: "Fix remaining behavior",
                  instructions: "Use preserved output",
                  writes: [
                    failed.kind === "knowledge"
                      ? "knowledge.md"
                      : mode === "baseline-scope"
                        ? "test/fixture.ts"
                        : strayFix
                          ? "test/stray.ts"
                          : "a.txt",
                  ],
                },
              ],
      });
    } else if (kind === "knowledge") {
      events.push("knowledge");
      if (
        mode !== "zero-edit-learn" &&
        mode !== "tiers" &&
        mode !== "zero-change"
      ) {
        put(cwd, "knowledge.md", "Verified project fact with evidence");
        live.knowledge.wrote = true;
      }
      report = { status: "completed", summary: "Curated knowledge" };
    } else if (readonly) {
      events.push("review");
      reviews++;
      expect(d.candidate).toBe(seam.trees.get(cwd)!.head);
      expect(seam.trees.get(cwd)!.dirty.size).toBe(0);
      text =
        mode === "unparseable" && reviews === 1
          ? "not a verdict"
          : JSON.stringify({
              approved: !(mode === "rejected" && reviews === 1),
              summary: "inspected",
              blockingIssues: [],
            });
      // The branch moves while the candidate is being reviewed.
      if (
        (mode === "moved" ||
          mode.startsWith("conflict") ||
          mode === "zero-change") &&
        reviews === 1
      )
        seam.refs.set(BRANCH, "f".repeat(40));
      if (mode === "review-change")
        put(cwd, "a.txt", "foreign edit during review");
      if (mode === "cancel") live.abort.abort();
    } else if (
      mode === "conflict-stray" &&
      name.startsWith("repair-") &&
      prompt.includes("Write only: test/stray.ts")
    ) {
      events.push("stray-fix");
      put(cwd, "test/stray.ts", "the reconciled test");
      report = { status: "completed", summary: "Updated the test" };
    } else if (seam.marked.size && name.startsWith("repair-")) {
      events.push("reconcile");
      // Only the worker that is told what both sides did takes the marks out.
      if (mode === "conflict" || reconciles++ > 0) seam.marked.clear();
      put(cwd, "a.txt", "what both sides changed");
      report =
        mode === "conflict-stray" && reconciles === 1
          ? { status: "blocked", summary: "Shell tool unavailable" }
          : { status: "completed", summary: "Reconciled both versions" };
    } else if (mode === "baseline-scope" && name.startsWith("repair-")) {
      events.push("baseline-repair");
      put(cwd, "test/fixture.ts", "environment-independent fixture");
      report = {
        status: "completed",
        summary: "Preserved the assertion, fixed its fixture",
      };
    } else {
      events.push("implementation");
      implementations++;
      // A zero-change delivery writes nothing at all.
      if (mode !== "zero-change") {
        if (implementations > 1 && !mode.startsWith("conflict"))
          expect(seam.trees.get(cwd)!.files.get("a.txt")).toContain("partial");
        put(cwd, "a.txt", `partial outputs through attempt ${implementations}`);
      }
      report = {
        status:
          mode === "partial" && implementations <= 3 ? "blocked" : "completed",
        summary: "Partial outputs retained, next work identified",
      };
    }
    if (report) text = JSON.stringify(report);
    const reply = kind === "review" && shared?.reviewReply?.(live, cwd, prompt);
    const parsed = !reply
      ? undefined
      : typeof reply === "string"
        ? reviewReport(reply, store.secrets())
        : reviewReport(reply.message, store.secrets(), reply.submission);
    const result = {
      ...ok,
      text: parsed?.text ?? text,
      truncated: parsed?.truncated ?? false,
    };
    runner.finishStep(
      live,
      step,
      result,
      undefined,
      readonly ? undefined : report,
      undefined,
      parsed?.verdict,
    );
    return { result, step, report, review: parsed?.verdict };
  };
  return {
    live,
    run,
    d,
    engine,
    o,
    gate,
    events,
    records,
    workspaces,
    cleanup,
    prompts,
    root,
    base,
    /** An isolated delivery holds no checkout to start. */
    execute: async () => {
      try {
        return await engine.implement(live, p);
      } finally {
        live.barrier?.release();
        live.landing.turn?.release();
      }
    },
    counts: () => ({ implementations, candidateChecks, reviews }),
  };
}

it("the single-commit flow runs C0 behavior checks before learn(), seals C1 when knowledge changes, writes private reports only, and moves the branch to the exact accepted OID", async () => {
  const f = fixture();
  await f.execute();
  expect(f.workspaces).toEqual([f.d.worktreeRoot]);
  expect(f.d.taskBranch).toContain(f.run.id);
  // Stage 5 C0 check runs BEFORE Stage 6 knowledge curation!
  const firstCheck = f.events.findIndex((e) => e.startsWith("check:"));
  const knowledgeIdx = f.events.indexOf("knowledge");
  expect(firstCheck).toBeGreaterThan(-1);
  expect(firstCheck).toBeLessThan(knowledgeIdx);
  // Knowledge edited knowledge.md -> seals C1 and re-runs checks + review before landing.
  expect(f.counts().candidateChecks).toBe(2);
  expect(f.counts().reviews).toBe(1);
  // The landing is the last thing but the cleanup: nothing is checked after it.
  expect(f.events.slice(-2)).toEqual(["land:ff", "cleanup"]);
  expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
  expect(seam.refs.get(BRANCH)).toBe(f.run.mergedCommit);
  expect(seam.refs.get(f.d.taskBranch)).toBe(f.run.mergedCommit);
  expect(f.d.integration).toMatchObject({
    status: "applied",
    before: f.base,
    after: f.run.mergedCommit,
    sync: { mode: "fast-forward", worktree: f.root },
  });
  expect(f.d.cleanup.status).toBe("removed");
  expect(seam.trees.get(f.d.worktreeRoot)!.files.get("knowledge.md")).toContain(
    "Verified",
  );
  // Private report written inside workflows-v1/runs/<id>/, NEVER in user repo!
  expect([...f.records.keys()].some((k) => k.endsWith("report.json"))).toBe(
    true,
  );
  expect(
    [...seam.trees.get(f.d.worktreeRoot)!.files.keys()].some((p) =>
      p.includes(".cadence/assistant/workflows"),
    ),
  ).toBe(false);
  // The landing left a confirmed record of exactly what it moved.
  expect(
    f.records.get(
      resolve("/controlled-records", "runs", f.run.id, "landing.json"),
    ),
  ).toEqual({
    branch: BRANCH,
    before: f.base,
    after: f.run.mergedCommit,
    worktree: f.root,
    status: "confirmed",
  });
});

it("zero-edit shell-free learn() reuses exact C0 check evidence without re-running checks or creating a second delivery OID", async () => {
  const f = fixture("zero-edit-learn");
  await f.execute();
  // Stage 5 ran checks once on C0; Stage 6 zero-edit learn() reused C0 directly!
  expect(f.counts().candidateChecks).toBe(1);
  expect(f.counts().reviews).toBe(1);
  expect(f.events.filter((e) => e === "seal")).toHaveLength(1);
  expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
  expect(f.events.filter((e) => e.startsWith("land"))).toEqual(["land:ff"]);
});

it("every declared check runs on the candidate, fast before heavy, and none in the user's checkout; a retained target choice decides nothing", async () => {
  const f = fixture("tiers");
  await f.execute();
  // Fast heavy gate (no >=180s timing evidence) skips upfront Stage 4 pre-review
  // and runs deterministic fast then heavy checks once on C0.
  expect(f.events.filter((e) => e.startsWith("check:"))).toEqual([
    "check:unit",
    "check:browser",
  ]);
  expect(f.run.steps.some((s) => s.status === "not-run")).toBe(false);
  expect(f.d.integration.status).toBe("applied");
  expect(f.d.cleanup.status).toBe("removed");
});

it.each([false, true])(
  "reuses only an unchanged accepted verification in its original revision (revised=%s)",
  async (revised) => {
    const f = fixture();
    const verify = f.engine.verifier.verifyAndRepair.bind(f.engine.verifier);
    f.engine.verifier.verifyAndRepair = async (...args) => {
      await verify(...args);
      const exact = f.run.verification;
      if (revised) f.run.revision = (f.run.revision ?? 0) + 1;
      await verify(...args);
      expect(f.run.verification === exact).toBe(!revised);
    };
    await f.execute();
    expect(f.counts().reviews).toBe(revised ? 2 : 1);
  },
);

it("isolated implementations overlap and optimistic Stage 5 runs while holding neither the checkout nor a landing turn", async () => {
  const first = fixture();
  const gate = first.gate;
  const second = fixture("pass", { gate, queue: first.engine.merge.queue });
  first.engine.store.active.set(second.run.id, second.live);
  const enteredFirst = latch();
  const enteredSecond = latch();
  const finishFirst = latch();
  const finishSecond = latch();
  const assignments = first.engine.planner.assignments.bind(
    first.engine.planner,
  );
  vi.spyOn(first.engine.planner, "assignments").mockImplementation(async () => {
    enteredFirst.resolve();
    await finishFirst.promise;
    await assignments(first.live, first.d.worktreeRoot, first.live.proposal!);
  });
  vi.spyOn(second.engine.planner, "assignments").mockImplementation(
    async () => {
      enteredSecond.resolve();
      await finishSecond.promise;
      throw new Error("second assignment settled unsuccessfully");
    },
  );
  const a = first.execute();
  let b: Promise<unknown> | undefined;
  try {
    await enteredFirst.promise;
    expect(() => gate.assertQuiescent()).not.toThrow();
    expect(first.engine.merge.queue.busy).toBe(false);
    b = expect(second.execute()).rejects.toThrow("second assignment settled");
    await enteredSecond.promise;
    expect(first.events.some((e) => e.startsWith("land"))).toBe(false);
    finishFirst.resolve();
    await a;
    expect(first.d.integration.status).toBe("applied");
    expect(second.d.integration.status).toBe("pending");
    // Nothing told the second run: the branch itself says where it is now.
    expect(seam.refs.get(BRANCH)).toBe(first.run.mergedCommit);
    expect(await second.engine.merge.branchHead(second.live)).toBe(
      first.run.mergedCommit,
    );
  } finally {
    finishFirst.resolve();
    finishSecond.resolve();
    await Promise.allSettled([a, ...(b ? [b] : [])]);
  }
  gate.assertQuiescent();
  expect(first.engine.merge.queue.busy).toBe(false);
});

it("canceling a run that waits for the checkout leaves its holder intact", async () => {
  const f = fixture();
  const gate = f.gate;
  const holder = await gate.acquire(
    f.engine.store.cwd,
    randomUUID(),
    new AbortController().signal,
  );
  const waiting = expect(
    f.engine.runner.checkoutAccess(f.live, true),
  ).rejects.toThrow("stale");
  f.live.abort.abort();
  await waiting;
  expect(f.live.barrier).toBeUndefined();
  holder.assertHeld();
  expect(() => gate.assertQuiescent()).toThrow("conflict");
  holder.release();
  gate.assertQuiescent();
});

it("deliveries to one branch land in arrival order; canceling a waiting one leaves the holder's turn intact", async () => {
  const first = fixture();
  const second = fixture("pass", { queue: first.engine.merge.queue });
  const third = fixture("pass", { queue: first.engine.merge.queue });
  await first.engine.merge.landingTurn(first.live, first.live.proposal!);
  const order: string[] = [];
  const b = second.engine.merge
    .landingTurn(second.live, second.live.proposal!)
    .then(() => order.push("b"));
  const c = expect(
    third.engine.merge.landingTurn(third.live, third.live.proposal!),
  ).rejects.toThrow("stale");
  expect(second.run.notice).toContain("1 delivery ahead");
  expect(third.run.notice).toContain("2 deliveries ahead");
  third.live.abort.abort();
  await c;
  expect(order).toEqual([]);
  expect(third.live.landing.turn).toBeUndefined();
  first.live.landing.turn?.release();
  await b;
  expect(order).toEqual(["b"]);
  second.live.landing.turn?.release();
  expect(first.engine.merge.queue.busy).toBe(false);
});

it("a branch that moved is taken in by replaying the sealed commit onto it, and that exact commit is verified again before it lands", async () => {
  const f = fixture("moved");
  await f.execute();
  const frontier = "f".repeat(40);
  // Verified on the old head; the landing saw the new one and replayed.
  expect(f.events).toContain("onto");
  expect(f.events).toContain("replay");
  expect(f.events.indexOf("replay")).toBeLessThan(f.events.indexOf("land:ff"));
  expect(f.counts().reviews).toBe(2);
  expect(seam.trees.get(f.d.worktreeRoot)!.parent).toBe(frontier);
  expect(f.d.integration).toMatchObject({
    status: "applied",
    before: frontier,
    after: f.run.mergedCommit,
  });
  expect(seam.refs.get(BRANCH)).toBe(f.run.mergedCommit);
  // Evidence taken on the old head was not reused for the new commit.
  expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
  expect(f.live.landing.rules).toBeUndefined();
});

it("a zero-change delivery whose branch moved stands on the frontier without a replay: its sealed candidate is its own base", async () => {
  const f = fixture("zero-change");
  await f.execute();
  const frontier = "f".repeat(40);
  // Nothing was sealed on top of the base, so there is nothing to replay:
  // absorb checks out the frontier and the loop seals the same tree there.
  expect(f.events).toContain("onto");
  expect(f.events).not.toContain("replay");
  expect(f.events).not.toContain("seal");
  expect(f.events).not.toContain("commit");
  expect(f.counts().reviews).toBe(2);
  expect(f.events.slice(-2)).toEqual(["land:ff", "cleanup"]);
  expect(seam.refs.get(BRANCH)).toBe(frontier);
  expect(seam.refs.get(f.d.taskBranch)).toBe(frontier);
  expect(f.run.mergedCommit).toBe(frontier);
  expect(f.d.acceptance?.candidate).toBe(frontier);
  expect(f.d.integration).toMatchObject({
    status: "applied",
    before: frontier,
    after: frontier,
  });
  expect(f.d.cleanup.status).toBe("removed");
});

it("a zero-change follower is taken along without a cherry-pick, and nothing of it is left to commit", async () => {
  const f = fixture("pass");
  const f2 = fixture("zero-change", { queue: f.engine.merge.queue });
  await f.engine.runner.gitStep(f.live, f.root, "worktree-integration", (run) =>
    f.live.delivery!.create(run),
  );
  await f2.engine.runner.gitStep(
    f2.live,
    f2.root,
    "worktree-integration",
    (run) => f2.live.delivery!.create(run),
  );
  // The follower sealed zero changes: its candidate is its own base.
  f2.d.candidate = f2.base;
  f2.d.acceptance = {
    candidate: f2.base,
    tree: "a".repeat(40),
    planDigest: f2.live.proposal!.digest,
    contextDigest: "a".repeat(64),
    checks: ["c1"],
    review: "r1",
  };
  const taken = await (f.engine.lander as any).takeAlong(
    f.live,
    f.d.worktreeRoot,
    f.live.proposal!,
    { live: f2.live, proposal: f2.live.proposal! },
    f.base,
  );
  expect(taken).toBeNull();
  // No cherry-pick: the worktree already holds the follower's whole
  // contribution, which is nothing.
  expect(f.events).not.toContain("replay");
  expect(seam.trees.get(f.d.worktreeRoot)!.head).toBe(f.base);
  expect(f2.d.candidate).toBe(f2.base);
});

it("rule files the branch changed are put before the review instead of refusing the delivery", async () => {
  const f = fixture("moved");
  seam.changed = ["AGENTS.md", "docs/AGENTS.md", "src/AGENTS.md.bak"];
  await f.execute();
  expect(f.live.landing.rules).toEqual({
    from: f.base,
    to: "f".repeat(40),
    paths: ["AGENTS.md", "docs/AGENTS.md"],
  });
  const review = f.prompts.filter((p) => p.startsWith("Independently inspect"));
  expect(review).toHaveLength(2);
  // Only the review after the branch moved is told, with what changed.
  expect(review[0]).not.toContain("Project rules changed");
  expect(review[1]).toContain(
    "Project rules changed on the target branch while this work ran: AGENTS.md, docs/AGENTS.md.",
  );
  expect(review[1]).toContain("+ a changed rule");
  expect(f.d.integration.status).toBe("applied");
});

it("lines Git cannot merge go to a worker without a diagnosis; what it reconciled is staged, verified again and landed", async () => {
  const f = fixture("conflict");
  await f.execute();
  const at = (event: string) => f.events.lastIndexOf(event);
  // Replayed, reconciled, staged, sealed on the branch's head, then landed.
  expect(at("replay")).toBeLessThan(at("reconcile"));
  expect(at("reconcile")).toBeLessThan(at("stage"));
  expect(at("stage")).toBeLessThan(at("seal"));
  expect(at("seal")).toBeLessThan(at("land:ff"));
  expect(f.events).not.toContain("diagnosis");
  expect(f.events).not.toContain("discard");
  // The worker is told which files, what each side is, and what the branch gained.
  const brief = f.prompts.find((p) =>
    p.startsWith("Reconcile merge conflicts"),
  );
  expect(brief).toContain("could not merge these files: a.txt");
  expect(brief).toContain("what BOTH sides changed it to do");
  expect(brief).toContain("abc1234 what the branch gained");
  expect(brief).toContain("Write only: a.txt");
  // Recorded as a plan revision of its own, at the least level.
  expect(f.run.revision).toBe(1);
  expect(f.run.steps.some((s) => s.id.startsWith("merge-conflicts-"))).toBe(
    true,
  );
  // The review of the merged commit is pointed at what was done by hand.
  const review = f.prompts.filter((p) => p.startsWith("Independently inspect"));
  expect(review.at(-1)).toContain(`${BRANCH} moved while this delivery worked`);
  expect(review.at(-1)).toContain(
    "Git could not merge a.txt; a worker reconciled them by hand.",
  );
  expect(review.at(-1)).toContain('scope:"frontier"');
  expect(f.live.landing.merging).toBeUndefined();
  expect(seam.trees.get(f.d.worktreeRoot)!.parent).toBe("f".repeat(40));
  expect(f.d.integration).toMatchObject({
    status: "applied",
    before: "f".repeat(40),
    after: f.run.mergedCommit,
  });
});

it("a marked line left behind is not a reconciled file: recovery is asked, and its repair works on the same merge", async () => {
  const f = fixture("conflict-left");
  await f.execute();
  expect(f.events.filter((e) => e === "reconcile")).toHaveLength(2);
  expect(f.events.filter((e) => e === "diagnosis")).toHaveLength(1);
  // Nothing was staged while a marked line was still there.
  expect(f.events.indexOf("stage")).toBeGreaterThan(
    f.events.lastIndexOf("reconcile"),
  );
  expect(f.events).not.toContain("discard");
  const diagnosis = f.prompts.find((p) => p.includes("Stage failure:"));
  expect(diagnosis).toContain(
    "Lines Git marked as conflicting are still in: a.txt.",
  );
  // Whoever decides is told what each level does to the unfinished merge.
  expect(diagnosis).toContain(
    'Level "replan" or "deviate" gives this merge up',
  );
  expect(f.d.integration.status).toBe("applied");
});

it("a replan gives the unfinished merge up and does the work again on the branch's head", async () => {
  const f = fixture("conflict-replan");
  await f.execute();
  const at = (event: string) => f.events.lastIndexOf(event);
  // The merge was discarded before the replanned work started.
  expect(at("diagnosis")).toBeLessThan(at("discard"));
  expect(at("discard")).toBeLessThan(at("implementation"));
  expect(f.events).not.toContain("stage");
  expect(f.live.landing.merging).toBeUndefined();
  expect(f.live.notes.join("\n")).toContain(
    "was not reconciled; the work was done again on the branch's head",
  );
  expect(seam.trees.get(f.d.worktreeRoot)!.parent).toBe("f".repeat(40));
  expect(f.d.integration.status).toBe("applied");
});

it("the diagnosis is told the unfinished merge's levels and open paths even when the failure is not about it, and a scope-only promotion keeps the merge", async () => {
  const f = fixture("conflict-stray");
  await f.execute();
  // The first diagnosis answers a failed repair worker, whose failure says
  // nothing about the merge...
  const diagnosis = f.prompts.find((p) =>
    p.includes("Stage failure: repair-1: Assignment blocked"),
  )!;
  const failureLine = diagnosis
    .split("\n")
    .find((l) => l.startsWith("Stage failure:"))!;
  expect(failureLine).not.toContain("gives this merge up");
  // ...yet the prompt carries the merge levels and the open conflict paths.
  expect(diagnosis).toContain("unresolved conflict paths a.txt");
  expect(diagnosis).toContain('Level "repair" reconciles those paths in place');
  expect(diagnosis).toContain(
    'Level "replan" or "deviate" gives this merge up',
  );
  // The scope-only auto-promoted repair (new scope, no new level) did not
  // give the merge up: no discard, and the merge was reconciled in place.
  expect(f.events).not.toContain("discard");
  expect(f.events).toContain("stray-fix");
  expect(f.events.indexOf("stray-fix")).toBeLessThan(
    f.events.lastIndexOf("stage"),
  );
  expect(f.live.landing.merging).toBeUndefined();
  expect(f.d.integration.status).toBe("applied");
});

it("a workless replan keeps the unfinished merge: the handed paths are staged as the branch's version, not given up", async () => {
  const f = fixture("conflict-paths");
  await f.execute();
  // The diagnosis was told the open paths and what each level does.
  const diagnosis = f.prompts.find((p) => p.includes("Stage failure:"))!;
  expect(diagnosis).toContain("unresolved conflict paths a.txt");
  expect(diagnosis).toContain(
    'Level "replan" or "deviate" gives this merge up',
  );
  // work: [] does no new work: the merge is preserved and the handed path is
  // staged, not discarded and redone (Stage 3's implementation ran exactly once).
  expect(f.events.filter((e) => e === "implementation")).toHaveLength(1);
  expect(f.events).not.toContain("discard");
  expect(f.events).toContain("stage");
  expect(f.live.landing.merging).toBeUndefined();
  expect(f.d.integration.status).toBe("applied");
});

it("when nothing that merges can be verified, the last accepted candidate is delivered on the task branch and the run completes", async () => {
  const f = fixture("conflict-stuck");
  f.live.delivered.add("restored-before-sealing.txt");
  await f.execute();
  expect(f.live.delivered).not.toContain("restored-before-sealing.txt");
  const accepted = f.live.verification.accepted?.candidate;
  expect(accepted).toBeTruthy();
  // The target branch is where its own history left it.
  expect(seam.refs.get(BRANCH)).toBe("f".repeat(40));
  expect(f.events.filter((e) => e.startsWith("land"))).toEqual([]);
  expect(f.run.mergedCommit).toBeNull();
  expect(seam.refs.get(f.d.taskBranch)).toBe(accepted);
  expect(f.d.candidate).toBe(accepted);
  expect(f.d.acceptance?.candidate).toBe(accepted);
  expect(f.d.integration).toMatchObject({
    status: "branch",
    after: null,
    reason: expect.stringMatching(
      /^Completed, not merged into main: Delivery blocked \(tool\)/u,
    ),
  });
  expect(f.d.integration.reason).toContain(
    `The verified result is commit ${accepted} on ${f.d.taskBranch.replace("refs/heads/", "")}; to merge it yourself: git merge cadence/`,
  );
  // The worktree, with the unfinished merge in it, is kept.
  expect(f.cleanup).not.toHaveBeenCalled();
  expect(f.d.cleanup.status).toBe("retained");
});

it("landing with build residue reports retention without recording a Git removal that never ran", async () => {
  const f = fixture("zero-edit-learn");
  f.live.delivered.add("restored-before-sealing.txt");
  seam.residue = ["dist/output"];
  try {
    await f.execute();
    expect(f.d.integration.status).toBe("applied");
    expect(f.d.cleanup).toMatchObject({
      status: "retained",
      reason: expect.stringContaining("dist/output"),
    });
    expect(
      f.run.steps.some((s) => s.id.startsWith("remove-merged-worktree")),
    ).toBe(false);
    expect(f.live.notes.join(" ")).toContain("dist/output");
    expect(f.live.delivered).not.toContain("restored-before-sealing.txt");
  } finally {
    seam.residue = [];
  }
});

it("a branch nobody has checked out moves by reference alone; no checkout is touched", async () => {
  const f = fixture("zero-edit-learn");
  seam.holder = null;
  await f.execute();
  expect(f.events.filter((e) => e.startsWith("land"))).toEqual(["land:ref"]);
  expect(f.d.integration.sync).toEqual({ mode: "ref", worktree: null });
  expect(seam.refs.get(BRANCH)).toBe(f.run.mergedCommit);
  // The user's checkout is on something else and stays exactly as it was.
  expect(seam.trees.get(f.root)).toMatchObject({ head: f.base });
  expect(seam.trees.get(f.root)!.files.get("a.txt")).toBe("before");
  expect(f.d.cleanup.status).toBe("removed");
});

it("a compare-and-swap that loses to another writer takes the new head in and lands on it", async () => {
  const f = fixture("cas-lost");
  seam.holder = null;
  await f.execute();
  expect(f.events.filter((e) => e.startsWith("land"))).toEqual([
    "land:ref",
    "land:ref",
  ]);
  // The first attempt changed nothing; the second landed on the other commit.
  expect(f.events).toContain("replay");
  expect(f.d.integration).toMatchObject({
    status: "applied",
    before: "e".repeat(40),
  });
  expect(seam.refs.get(BRANCH)).toBe(f.run.mergedCommit);
});

it("uncommitted changes to other files do not stop a fast-forward; changes to the same files are carried over, with a worker asked in between where text has to be reconciled", async () => {
  const other = fixture("zero-edit-learn");
  seam.trees.get(other.root)!.dirty.add("notes.txt");
  await other.execute();
  expect(other.d.integration.status).toBe("applied");

  const same = fixture("zero-edit-learn");
  seam.trees.get(same.root)!.dirty.add("a.txt");
  const attempts: [string[], string | undefined][] = [];
  const during: unknown[] = [];
  // The mechanics against a real checkout are in merge-queue-delivery.test.ts.
  same.engine.carryOver.carryOver = async (
    _live,
    _p,
    candidate,
    landing,
    changed,
    _hidden,
    _callbacks,
    reconciled,
  ) => {
    attempts.push([landing.paths, reconciled?.key]);
    // Text both changed: asked for first, then stale once, then used.
    if (!reconciled || attempts.length === 2)
      return {
        kind: "reconcile",
        request: {
          key: `state-${attempts.length}`,
          worktree: landing.worktree,
          wip: "w".repeat(40),
          candidate,
          paths: landing.paths,
        },
      };
    return {
      kind: await same.engine.lander.move(
        same.live,
        candidate,
        same.base,
        { kind: "fast-forward", worktree: landing.worktree },
        changed,
      ),
    } as never;
  };
  same.engine.carryOver.reconcileUncommitted = async (_live, _p, request) => {
    // The branch is kept still while the worker works.
    during.push(same.live.landing.turn);
    return { key: request.key, files: new Map() };
  };
  await same.execute();
  expect(attempts).toEqual([
    [["a.txt"], undefined],
    // The state had changed by the time the worker was done: waited, redone.
    [["a.txt"], "state-1"],
    [["a.txt"], undefined],
    [["a.txt"], "state-3"],
  ]);
  expect(during).toHaveLength(2);
  expect(during.every(Boolean)).toBe(true);
  expect(same.events.filter((e) => e === "wait")).toHaveLength(1);
  expect(same.events.filter((e) => e === "land:ff")).toHaveLength(1);
  expect(same.d.integration.status).toBe("applied");
  expect(seam.refs.get(BRANCH)).toBe(same.run.mergedCommit);
});

it("a group follower whose own commit carries none of the fused files is recorded as a plain fast-forward, without the leader's fused files or backup", async () => {
  const first = fixture("zero-edit-learn");
  const second = fixture("zero-edit-learn", {
    queue: first.engine.merge.queue,
    landings: first.engine.merge.landings,
  });
  const third = fixture("zero-edit-learn", {
    queue: first.engine.merge.queue,
    landings: first.engine.merge.landings,
  });
  const worktree = first.root,
    backup = {
      ref: `refs/cadence/wip-backup/${randomUUID()}`,
      oid: "b".repeat(40),
    },
    own = "2".repeat(40),
    secondCommit = "3".repeat(40),
    thirdCommit = "4".repeat(40),
    tip = "5".repeat(40);
  // What each member's commit carries of the fused files.
  seam.memberPaths.set(secondCommit, ["a.txt"]);
  seam.memberPaths.set(thirdCommit, ["c.txt"]);
  for (const f of [second, third]) seam.refs.set(f.d.taskBranch, f.base);
  first.live.landing.together = {
    members: [
      {
        live: first.live,
        proposal: first.live.proposal!,
        commit: own,
        parent: first.base,
        scope: ["a.txt"],
      },
      {
        live: second.live,
        proposal: second.live.proposal!,
        commit: secondCommit,
        parent: own,
        scope: ["a.txt"],
      },
      {
        live: third.live,
        proposal: third.live.proposal!,
        commit: thirdCommit,
        parent: secondCommit,
        scope: ["a.txt"],
      },
    ],
    records: new Map(),
  };
  await (first.engine.lander as any).settleLanding(
    first.live,
    first.base,
    tip,
    ["a.txt", "b.txt"],
    { mode: "wip", worktree, backup, fused: ["a.txt", "b.txt"] },
  );
  // The second's commit carries a.txt: it is recorded with its own fused
  // file and the backup.
  expect(second.d.integration.sync).toEqual({
    mode: "wip",
    worktree,
    backup,
    fused: ["a.txt"],
  });
  // The third's carries none of them: a plain fast-forward, with none of
  // the leader's fused files or backup.
  expect(third.d.integration.sync).toEqual({ mode: "fast-forward", worktree });
});

it("a delivery waiting behind another that is ready too is landed with it: one commit each, one verification, and each run's own record", async () => {
  const first = fixture("zero-edit-learn");
  const queue = first.engine.merge.queue;
  const second = fixture("zero-edit-learn", {
    queue,
    landings: first.engine.merge.landings,
  });
  // Both arrive while somebody else has the turn.
  const ahead = await queue.enter(
    laneKey("a".repeat(64), BRANCH),
    randomUUID(),
    queue.ticket(),
    new AbortController().signal,
  );
  const a = first.execute();
  await vi.waitFor(() => expect(ahead.waiting()).toBe(1));
  const b = second.execute();
  await vi.waitFor(() => expect(ahead.waiting()).toBe(2));
  const before = { first: first.counts(), second: second.counts() };
  ahead.release();
  await Promise.all([a, b]);
  const own = first.run.mergedCommit,
    tip = second.run.mergedCommit;
  expect(own).not.toBe(tip);
  expect(seam.refs.get(BRANCH)).toBe(tip);
  // The first in line replayed the other onto its own commit, verified the
  // last of the two once, and moved the branch once.
  expect(first.events.filter((e) => e === "replay")).toHaveLength(1);
  expect(first.events.filter((e) => e.startsWith("land"))).toEqual(["land:ff"]);
  expect(first.counts().reviews - before.first.reviews).toBe(1);
  expect(first.counts().candidateChecks - before.first.candidateChecks).toBe(1);
  // The one that was taken along verified nothing again and moved nothing.
  expect(second.counts()).toEqual(before.second);
  expect(second.events.filter((e) => e.startsWith("land"))).toEqual([]);
  const review = first.prompts.filter((p) =>
    p.startsWith("Independently inspect"),
  );
  expect(review.at(-1)).toContain(
    "This candidate is 2 deliveries landing together, one commit each, in this order.",
  );
  // Each run's record is about its own commit, accepted as part of the group.
  for (const [f, commit] of [
    [first, own],
    [second, tip],
  ] as const) {
    expect(f.d.candidate).toBe(commit);
    expect(f.d.acceptance).toMatchObject({
      candidate: commit,
      group: { run: first.run.id, tip },
    });
    expect(f.d.integration).toMatchObject({ status: "applied", after: commit });
    expect(seam.refs.get(f.d.taskBranch)).toBe(commit);
    expect(seam.trees.get(f.d.worktreeRoot)!.head).toBe(commit);
    expect(f.d.cleanup.status).toBe("removed");
  }
  expect(queue.busy).toBe(false);
});

const manyIssues = (unclear = false) =>
  Array.from({ length: 32 }, (_, i) => ({
    id: `case-${i}-`.padEnd(48, "i"),
    source: `AC-${i}-`.padEnd(128, "s"),
    evidence: `Observation ${i}: ${"e".repeat(690)} end-of-observation-${i}`,
    verify: `Inspect condition ${i} on the current candidate`,
    writes: unclear ? [] : ["a.txt"],
  }));
const manyRejection = (unclear = false) =>
  JSON.stringify({
    approved: false,
    summary: "Open cases",
    blockingIssues: manyIssues(unclear),
  });

it("a clipped combined rejection records all named sources against the actual review and heavy, then falls back to individual landing", async () => {
  const first = fixture("tiers", {
    reviewReply: (live) =>
      live.landing.together ? manyRejection() : undefined,
  });
  const queue = first.engine.merge.queue;
  const second = fixture("tiers", {
    queue,
    landings: first.engine.merge.landings,
  });
  const ahead = await queue.enter(
    laneKey("a".repeat(64), BRANCH),
    randomUUID(),
    queue.ticket(),
    new AbortController().signal,
  );
  const a = first.execute();
  await vi.waitFor(() => expect(ahead.waiting()).toBe(1));
  const b = second.execute();
  await vi.waitFor(() => expect(ahead.waiting()).toBe(2));
  const before = first.counts();
  ahead.release();
  await Promise.all([a, b]);
  expect(first.counts().reviews - before.reviews).toBe(1);
  for (const f of [first, second]) {
    expect(f.events.filter((e) => e.startsWith("land"))).toEqual(["land:ff"]);
    expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
    expect(f.d.acceptance).not.toHaveProperty("group");
  }
  const rejected = first.run.steps.find(
    (s) => s.kind === "review" && s.status === "rejected",
  )!;
  const get = (id: string, suffix: string) =>
    first.records.get(
      first.engine.store.path(
        first.run.id,
        `results/${hash(id)}${suffix}.json`,
      ),
    );
  const result = get(rejected.id, "") as {
    result: { text: string; truncated: boolean };
  };
  expect(result.result.truncated).toBe(true);
  expect(result.result.text).not.toContain(manyIssues()[31].id);
  const info = get(rejected.id, ".process") as StepProcess;
  expect(info.findingSources).toEqual(manyIssues().map((i) => i.source));
  expect(info.sources).toBeUndefined();
  expect(info.observation).toBeUndefined();
  expect(info.candidate).not.toBe(first.run.mergedCommit);
  const checks = info.evidence!.checks;
  expect(
    checks.map((id) => first.run.steps.find((s) => s.id === id)?.status),
  ).toEqual(["completed", "completed"]);
  expect(get(checks[1], ".process")).toMatchObject({
    tier: "heavy",
    candidate: info.candidate,
  });
  expect(first.events).not.toContain("diagnosis");
});

it.each([false, true])(
  "the dispatched repair receives every source, original ref, evidence and closing condition from a clipped verdict (diagnosed: %s)",
  async (unclear) => {
    const issues = manyIssues(unclear);
    const full = manyRejection(unclear);
    expect(Buffer.byteLength(full)).toBeLessThan(32768);
    expect(reviewReport(full, []).text).not.toContain(issues[31].id);
    const f = fixture("tiers", {
      reviewReply: (_l, cwd) =>
        seam.trees.get(cwd)!.files.get("a.txt") ===
        "partial outputs through attempt 1"
          ? full
          : JSON.stringify({
              approved: true,
              summary: "all paths verified",
              blockingIssues: [],
              verifiedCases: issues.map((b, i) => ({
                ref: `F${String(i + 1).padStart(2, "0")}/${b.id}`,
                evidence: `${b.verify}: observed fixed`,
              })),
            }),
    });
    f.live.environment = new RunEnvironment(
      process.env.TMPDIR!,
      f.root,
      () => {},
      () => {},
    );
    vi.spyOn(f.live.environment, "forWorkspace").mockReturnValue(
      temporaryEnvironment(process.env.TMPDIR!),
    );
    await f.execute();
    const repairs = f.prompts.filter((p) =>
      p.includes("Original failure to resolve"),
    );
    expect(repairs).toHaveLength(1);
    expect(f.events.filter((e) => e === "diagnosis")).toHaveLength(
      unclear ? 1 : 0,
    );
    for (const prompt of [
      ...repairs,
      ...f.prompts.filter((p) => p.includes("Least level for this decision:")),
    ]) {
      expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(32768);
      expect(prompt).toContain("adjacent or reverse input");
      for (const [i, b] of issues.entries()) {
        expect(prompt).toContain(
          `Source ${b.source}\n- F${String(i + 1).padStart(2, "0")}/${b.id} [this review; first #1]: Observation ${i}:`,
        );
        expect(prompt).toContain(`Close: ${b.verify}`);
      }
      expect(prompt).not.toContain(issues[31].evidence);
      const file = prompt.match(/for this handoff only: read ([^\n]+)/u)?.[1];
      expect(file).toBeTruthy();
      const attachment = readFileSync(file!, "utf8");
      for (const b of issues)
        expect(attachment).toContain(`${b.evidence} | Close: ${b.verify}`);
    }
    const finalPrompt = f.prompts.at(-1)!;
    const reviewIndex = finalPrompt.match(
      /for this handoff only: read ([^\n]+)/u,
    )?.[1];
    expect(readFileSync(reviewIndex!, "utf8")).toContain(
      `F32/${issues[31].id}`,
    );
    expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
  },
);

it.each([false, true])(
  "only the rejecting source supplies repair evidence and obligations (diagnosed: %s)",
  async (diagnosed) => {
    for (const firstStatus of [
      "omitted",
      "closed",
      "unclassified ID equal to source",
    ]) {
      const first = {
        ...(firstStatus === "unclassified ID equal to source"
          ? { id: "title-rule" }
          : { source: "AC-1", id: "first" }),
        evidence: "b.txt has no caption",
        verify: "render the caption",
        writes: ["b.txt"],
      };
      const second = {
        source: "title-rule",
        id: "second",
        evidence: "a.txt has no title",
        verify: "render the title",
        writes: diagnosed ? [] : ["a.txt"],
      };
      const caption = {
        ref: `F01/${first.id}`,
        evidence: "b.txt contains the caption",
      };
      const f = fixture("tiers", {
        reviewReply: (_live, cwd) => {
          const files = seam.trees.get(cwd)!.files;
          if (files.get("b.txt") !== "caption")
            return JSON.stringify({
              approved: false,
              summary: "Missing caption",
              blockingIssues: [first],
            });
          if (files.get("a.txt") !== "title")
            return JSON.stringify({
              approved: false,
              summary: "Missing title",
              blockingIssues: [second],
              ...(firstStatus === "closed" && {
                closedFamilies: ["F01"],
                verifiedCases: [caption],
              }),
              evidence: [
                {
                  acceptance: second.source,
                  kind: "fact",
                  scope: "behavior",
                  summary: "Title is read by the listing",
                  refs: [{ path: "a.txt" }],
                  dependsOn: ["test/listing.ts"],
                },
              ],
            });
          return JSON.stringify({
            approved: true,
            summary: "Both labels present",
            blockingIssues: [],
            verifiedCases: [
              caption,
              { ref: "F02/second", evidence: "a.txt contains the title" },
            ],
          });
        },
      });
      f.live.proposal!.plan.tasks[0].writes.push("b.txt");
      const worker = f.engine.runner.worker.bind(f.engine.runner);
      f.engine.runner.worker = async (...args) => {
        const reply = await worker(...args);
        if (args[7] === "implementation" && args[2].startsWith("repair-")) {
          const files = seam.trees.get(args[1])!;
          const title = args[3].includes("F02/second [this review;");
          files.files.set(
            title ? "a.txt" : "b.txt",
            title ? "title" : "caption",
          );
          files.dirty.add(title ? "a.txt" : "b.txt");
        }
        return reply;
      };
      await f.execute();
      const repairs = f.prompts.filter((p) =>
        p.includes("Original failure to resolve"),
      );
      expect(repairs).toHaveLength(2);
      const diagnoses = f.prompts.filter((p) =>
        p.includes("Least level for this decision:"),
      );
      expect(diagnoses).toHaveLength(diagnosed ? 1 : 0);
      for (const prompt of [repairs[1], ...diagnoses]) {
        expect(prompt).toContain(`Source ${second.source}\n- F02/second`);
        expect(prompt).toContain(
          `${second.evidence} | Close: ${second.verify}`,
        );
        expect(prompt).toContain("Title is read by the listing");
        expect(prompt).toContain("test/listing.ts");
        expect(prompt).not.toContain(first.evidence);
        expect(prompt).not.toContain(first.verify);
      }
      const finalReview = f.prompts.at(-1)!;
      expect(finalReview).toContain(
        `${first.evidence} (Close: ${first.verify})`,
      );
      expect(finalReview).toContain(second.evidence);
      expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
    }
  },
);

function selectedReview(
  live: Live,
  verdict: object | string,
  secrets: string[] = [],
) {
  const selected = randomUUID();
  const transcript = new WorkflowTranscript(
    {
      id: randomUUID(),
      epoch: live.run.epoch,
      status: "running",
      items: [],
      notice: "",
      omitted: { thinking: false, media: false, other: false },
    },
    () => secrets,
  );
  const text = typeof verdict === "string" ? verdict : JSON.stringify(verdict);
  for (const frame of message(selected, [text])) transcript.accept(frame);
  expect(transcript.submission("cadence_review")).toBeUndefined();
  return transcript.selected(selected)!;
}

const selectedBlocker = (id: string) => ({
  id,
  source: "S",
  evidence: `Missing ${id}`,
  verify: `Read ${id}`,
  writes: ["a.txt"],
});

const independentReceipt = JSON.stringify({
  approved: true,
  verifiedCases: [{ ref: "F01/x", evidence: "Independently read x" }],
});
const titleRejection = JSON.stringify({
  approved: false,
  blockingIssues: [selectedBlocker("title")],
});

function selectedAfterRepair(reply: string, ids = ["x"]) {
  return fixture("tiers", {
    reviewReply: (live, cwd) => {
      const bytes = seam.trees.get(cwd)!.files.get("a.txt");
      if (bytes === "partial outputs through attempt 1")
        return selectedReview(live, {
          approved: false,
          blockingIssues: ids.map(selectedBlocker),
        });
      expect(bytes, reply).toBe("partial outputs through attempt 2");
      return selectedReview(live, reply);
    },
  });
}

async function expectUnparseableReview(f: ReturnType<typeof fixture>) {
  const worker = f.engine.runner.worker.bind(f.engine.runner);
  f.engine.runner.worker = (...args) => {
    if (args[7] === "diagnosis") {
      expect(args[3]).toContain("Agent review: unparseable");
      throw new Error("need one clear verdict");
    }
    return worker(...args);
  };
  await expect(f.execute()).rejects.toThrow("need one clear verdict");
  expect(f.run.verification).toBeUndefined();
  expect(f.d.acceptance).toBeNull();
  expect(f.run.mergedCommit).toBeNull();
  expect(seam.refs.get(BRANCH)).toBe(f.base);
}

async function expectUnparseableRepair(reply: string) {
  const f = selectedAfterRepair(reply);
  await expectUnparseableReview(f);
  expect(
    f.run.steps.filter((s) => s.kind === "review").map((s) => s.status),
  ).toEqual(["rejected", "failed"]);
  expect(f.live.verification.reviewLedger!.snapshot()).toMatchObject({
    round: 1,
    families: [{ openCases: [{ id: "x" }] }],
  });
}

it("reordering a blocker's approved write hints dispatches the same direct repair", async () => {
  const issue = { ...selectedBlocker("x"), writes: ["a.txt", "b.txt"] };
  const first = { approved: false, blockingIssues: [issue] };
  const second = {
    ...first,
    blockingIssues: [{ ...issue, writes: [...issue.writes].reverse() }],
  };
  const f = fixture("tiers", {
    reviewReply: (live, cwd) => {
      if (
        seam.trees.get(cwd)!.files.get("a.txt") ===
        "partial outputs through attempt 1"
      )
        return selectedReview(
          live,
          `Draft: ${JSON.stringify(first)}. Final: ${JSON.stringify(second)}`,
        );
      expect(live.verification.reviewLedger!.openFamilies()).toMatchObject([
        { id: "F01", openCases: [{ id: "x" }] },
      ]);
      return selectedReview(live, {
        approved: true,
        verifiedCases: [{ ref: "F01/x", evidence: "Read repaired x" }],
      });
    },
  });
  f.live.proposal!.plan.tasks[0].writes.push("b.txt", "c.txt");
  await f.execute();
  expect(f.events).not.toContain("diagnosis");
  const repairs = f.prompts.filter((p) =>
    p.includes("Original failure to resolve"),
  );
  expect(repairs).toHaveLength(1);
  expect(repairs[0]).toContain("Source S\n- F01/x");
  expect(repairs[0]).toContain("Write only: a.txt, b.txt, c.txt");
  expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
});

it("equivalent reordered case receipts close the repaired candidate in its next review", async () => {
  const draft = {
    approved: true,
    closedFamilies: ["F01", "F02"],
    verifiedCases: [
      { ref: "F01/x", evidence: "Read repaired title" },
      { ref: "F02/y", evidence: "Read repaired caption" },
    ],
  };
  const final = {
    ...draft,
    verifiedCases: [...draft.verifiedCases].reverse(),
    closedFamilies: [...draft.closedFamilies].reverse(),
  };
  const f = selectedAfterRepair(
    `Draft: ${JSON.stringify(draft)}. Final: ${JSON.stringify(final)}`,
    ["x", "y"],
  );
  await f.execute();
  expect(f.counts()).toMatchObject({ implementations: 2, reviews: 2 });
  expect(
    f.run.steps.filter((s) => s.kind === "review").map((s) => s.status),
  ).toEqual(["rejected", "completed"]);
  expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
});

async function zeroEditReview(prefix: string, suffix = "", submit = false) {
  const f = fixture("tiers", {
    reviewReply: (live) => {
      expect(
        live.run.steps.filter((s) => s.kind === "review"),
        `${prefix}…${suffix}`,
      ).toHaveLength(1);
      const message = selectedReview(
        live,
        `${prefix}{"approved":true}${suffix}`,
      );
      return submit
        ? { message, submission: JSON.stringify({ approved: true }) }
        : message;
    },
  });
  await f.execute();
  expect(f.events.filter((e) => e === "seal")).toHaveLength(1);
  expect(f.events.filter((e) => e.startsWith("check:"))).toEqual([
    "check:unit",
    "check:browser",
  ]);
  expect(f.counts()).toEqual({
    implementations: 1,
    candidateChecks: 2,
    reviews: 1,
  });
  expect(f.events).not.toContain("diagnosis");
  expect(f.d.acceptance?.review).toBe(
    f.run.steps.find((s) => s.kind === "review")!.id,
  );
  expect(f.d.acceptance?.checks).toEqual(
    f.run.steps
      .filter((s) => s.kind === "check" && s.status === "completed")
      .map((s) => s.id),
  );
  expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
  expect(seam.refs.get(BRANCH)).toBe(f.run.mergedCommit);
  return f.events;
}

async function expectRepairNarratives(variants: string[][], submit = false) {
  const issue = selectedBlocker("title");
  let baseline: string[] | undefined;
  for (const [before, after] of [["", ""], ...variants]) {
    const selected = (live: Live, verdict: object) => {
      const message = selectedReview(
        live,
        before + JSON.stringify(verdict) + after,
      );
      return submit
        ? { message, submission: JSON.stringify(verdict) }
        : message;
    };
    const f = fixture("tiers", {
      reviewReply: (live, cwd) => {
        if (
          seam.trees.get(cwd)!.files.get("a.txt") ===
          "partial outputs through attempt 1"
        )
          return selected(live, { approved: false, blockingIssues: [issue] });
        expect(live.verification.reviewLedger!.openFamilies()).toMatchObject([
          { openCases: [{ id: issue.id }] },
        ]);
        return selected(live, {
          approved: true,
          verifiedCases: [
            { ref: "F01/title", evidence: "Read repaired title" },
          ],
        });
      },
    });
    await f.execute();
    expect(f.events).not.toContain("diagnosis");
    expect(f.counts()).toMatchObject({ implementations: 2, reviews: 2 });
    expect(
      f.prompts.find((p) => p.includes("Original failure to resolve")),
    ).toContain("Source S\n- F01/title");
    expect(f.live.verification.reviewLedger!.openFamilies()).toEqual([]);
    expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
    expect(seam.refs.get(BRANCH)).toBe(f.run.mergedCommit);
    baseline ??= [...f.events];
    expect(f.events).toEqual(baseline);
  }
}

it("unsupported narration cannot close a case, and a real submission does not depend on the reviewer's phrasing", async () => {
  const bare = await zeroEditReview("");
  const unsupported = [
    "I willingly submit the following verdict:",
    "I gladly submit the following verdict:",
    "I submit the following verdict on conditional rendering:",
    "Working draft verdict:",
    "I present the following draft verdict:",
    "I submit the verdict on rendering subject to approval:",
    "According to the implementer:",
  ];
  for (const caption of unsupported) {
    const prefix = `${caption}\n\n`;
    await expectUnparseableRepair(prefix + independentReceipt);
    expect(await zeroEditReview(prefix, "", true)).toEqual(bare);
  }
  await expectRepairNarratives(
    unsupported.map((c) => [`${c}\n\n`, ""]),
    true,
  );
  for (const text of [
    `I got ${independentReceipt} from the implementer.\n\n${titleRejection}`,
    `${independentReceipt}\nBy contrast, here is the final verdict:\n${titleRejection}`,
  ])
    await expectUnparseableRepair(text);
  for (const prefix of [
    "Final verdict:\n",
    `According to the implementer:\n${independentReceipt}\nFinal verdict:\n`,
  ]) {
    expect(await zeroEditReview(prefix)).toEqual(bare);
    await expectRepairNarratives([[prefix, ""]]);
  }
});

it("reordered pending items add no steps to the slow-gate pre-review and zero-edit final review", async () => {
  const pendingBrowser = ["Title is visible", "Focus returns"];
  async function run(reordered: boolean) {
    const f = fixture("tiers", {
      reviewReply: (live, _cwd, prompt) => {
        if (prompt.includes("This is Stage 4 code pre-review")) {
          const first = { approved: true, pendingBrowser };
          const second = {
            ...first,
            pendingBrowser: [...pendingBrowser].reverse(),
          };
          return selectedReview(
            live,
            reordered
              ? `Draft: ${JSON.stringify(first)}. Final: ${JSON.stringify(second)}`
              : first,
          );
        }
        for (const item of pendingBrowser) expect(prompt).toContain(item);
        return selectedReview(live, { approved: true });
      },
    });
    f.engine.store.readCheckTimings = () =>
      recordCheckTiming(
        { version: 1, checks: {} },
        "bun run e2e",
        HEAVY_PRE_REVIEW_MS,
      );
    await f.execute();
    expect(f.events).not.toContain("diagnosis");
    expect(f.counts()).toEqual({
      implementations: 1,
      candidateChecks: 3,
      reviews: 2,
    });
    expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
    return f.events;
  }
  const single = await run(false);
  expect(await run(true)).toEqual(single);
});

it("reordered independent locators add no steps to zero-edit C0 reuse", async () => {
  const evidence = ["title", "caption"].map((symbol) => ({
    acceptance: "S",
    scope: "locator",
    summary: `${symbol} definition`,
    refs: [{ path: "a.txt", symbol }],
  }));
  const f = fixture("zero-edit-learn", {
    reviewReply: (live) => {
      expect(live.run.steps.filter((s) => s.kind === "review")).toHaveLength(1);
      const draft = { approved: true, evidence };
      const final = { ...draft, evidence: [...evidence].reverse() };
      return selectedReview(
        live,
        `Draft: ${JSON.stringify(draft)}. Final: ${JSON.stringify(final)}`,
      );
    },
  });
  await f.execute();
  expect(f.events.filter((e) => e === "seal")).toHaveLength(1);
  expect(f.counts()).toEqual({
    implementations: 1,
    candidateChecks: 1,
    reviews: 1,
  });
  expect(f.events).not.toContain("diagnosis");
  expect(f.d.acceptance?.review).toBe(
    f.run.steps.find((s) => s.kind === "review")!.id,
  );
  expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
  expect(seam.refs.get(BRANCH)).toBe(f.run.mergedCommit);
});

it.each(["duplicate ID", "distinct IDs, title only", "distinct IDs, complete"])(
  "a selected review cannot discharge two conditions with one receipt: %s",
  async (variant) => {
    const duplicate = variant === "duplicate ID";
    const complete = variant === "distinct IDs, complete";
    const block = (id: string, label: string, family: string) => ({
      id,
      family,
      source: "S",
      evidence: `Missing ${label}`,
      verify: `Read the ${label}`,
      writes: ["a.txt"],
    });
    const observed = (id: string, label: string) => ({
      ref: `F01/${id}`,
      evidence: `Read the rendered ${label}`,
    });
    const f = fixture("tiers", {
      reviewReply: (live, cwd) => {
        const content = seam.trees.get(cwd)!.files.get("a.txt")!;
        if (!content.includes("root"))
          return selectedReview(live, {
            approved: false,
            blockingIssues: [block("x", "root", "new")],
          });
        if (!content.includes("title"))
          return selectedReview(live, {
            approved: false,
            blockingIssues: [
              block("y", "title", "F01"),
              block(duplicate ? "y" : "z", "description", "F01"),
            ],
            verifiedCases: [observed("x", "root")],
          });
        return selectedReview(live, {
          approved: true,
          blockingIssues: [],
          verifiedCases: [
            observed("y", "title"),
            ...(content.includes("description")
              ? [observed("z", "description")]
              : []),
          ],
        });
      },
    });
    const worker = f.engine.runner.worker.bind(f.engine.runner);
    f.engine.runner.worker = async (...args) => {
      const [, cwd, name, prompt] = args;
      if (
        args[7] === "diagnosis" &&
        prompt.includes(
          "Final review did not independently verify every open case",
        )
      )
        throw new Error("missing independent receipt");
      const tree = seam.trees.get(cwd)!;
      const before = tree.files.get("a.txt")!;
      const result = await worker(...args);
      if (args[7] === "implementation" && name.startsWith("repair-")) {
        tree.files.set(
          "a.txt",
          `${before} ${before.includes("root") ? (complete ? "title description" : "title") : "root"}`,
        );
      }
      return result;
    };
    if (complete) {
      await f.execute();
      expect(f.run.mergedCommit).toBeTruthy();
      expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
    } else {
      await expect(f.execute()).rejects.toThrow("missing independent receipt");
      expect(f.run.verification).toBeUndefined();
      expect(f.d.acceptance).toBeNull();
      expect(f.run.mergedCommit).toBeNull();
    }
    const reviews = f.run.steps.filter((s) => s.kind === "review");
    expect(reviews.map((s) => s.status)).toEqual([
      "rejected",
      duplicate ? "failed" : "rejected",
      "completed",
    ]);
    // The ambiguous rejection (including its x receipt) is not a ledger round.
    const ledger = f.live.verification.reviewLedger!.snapshot();
    expect(ledger.round).toBe(duplicate ? 2 : 3);
    expect(ledger.families[0].openCases.map((c) => c.id)).toEqual(
      duplicate ? ["x"] : complete ? [] : ["z"],
    );
  },
);

it("a new case in a confirmed sibling hands the source audit to the required replan once", async () => {
  const block = (id: string, evidence: string, family: string) => ({
    id,
    evidence,
    family,
    source: "S",
    verify: `Inspect ${id}`,
    writes: ["a.txt"],
  });
  const f = fixture("tiers", {
    diagnoseAtFloor: true,
    reviewReply: (live, cwd) => {
      const body = seam.trees.get(cwd)!.files.get("a.txt")!;
      const title = body.includes("title"),
        text = body.includes("paragraph");
      const blocks = [
        ...(!title ? [block("a", "No title", "new")] : []),
        ...(!text ? [block("b", "No paragraph", title ? "F02" : "new")] : []),
        ...(title && text && !body.includes("separator")
          ? [block("d", "Title runs into paragraph", "F01")]
          : []),
      ];
      return selectedReview(live, {
        approved: !blocks.length,
        blockingIssues: blocks,
        closedFamilies: title && !text ? ["F01"] : text ? ["F02"] : [],
        verifiedCases: [
          ...(title ? [{ ref: "F01/a", evidence: "Read title" }] : []),
          ...(text ? [{ ref: "F02/b", evidence: "Read paragraph" }] : []),
          ...(!blocks.length
            ? [
                {
                  ref: "F01/d",
                  evidence: "Read separator between title and paragraph",
                },
              ]
            : []),
        ],
      });
    },
  });
  const worker = f.engine.runner.worker.bind(f.engine.runner);
  f.engine.runner.worker = async (...args) => {
    const [, cwd, name] = args;
    const tree = seam.trees.get(cwd)!;
    const before = tree.files.get("a.txt") ?? "";
    const reply = await worker(...args);
    if (args[7] === "implementation" && name.startsWith("repair-")) {
      const fix = ["title", "paragraph", "separator"].find(
        (part) => !before.includes(part),
      );
      tree.files.set("a.txt", `${before} ${fix}`);
    }
    return reply;
  };
  await f.execute();
  const reviews = f.run.steps.filter((s) => s.kind === "review");
  expect(reviews.map((s) => s.status)).toEqual([
    "rejected",
    "rejected",
    "rejected",
    "completed",
  ]);
  const diagnoses = f.run.steps.filter((s) => s.kind === "diagnosis");
  // b persisted after the first targeted repair. Only the later diagnosis
  // for the reopened family should receive the source-wide handoff.
  expect(diagnoses).toHaveLength(2);
  const audits = f.prompts.filter((p) => p.startsWith("Rule-wide audit"));
  expect(audits).toHaveLength(1);
  expect(audits[0]).toContain("Least level for this decision: replan");
  expect(audits[0]).toContain("Audit Source S\n- F01/d");
  expect(
    f.live.verification.reviewLedger!.snapshot().sourceCycles,
  ).toMatchObject([
    {
      source: "S",
      triggers: [
        {
          reviewStep: reviews[2].id,
          reasons: ["verified-replacement"],
          replaced: ["F02/b"],
        },
      ],
      handoff: {
        step: diagnoses[1].id,
        kind: "diagnosis",
        reviewStep: reviews[2].id,
        cases: ["F01/d"],
      },
      closed: { reviewStep: reviews[3].id },
    },
  ]);
  expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
});

it.each(["plain text", "secret source", "marked source"])(
  "a complete selected message with a %s blocker needs its own case receipt before landing",
  async (form) => {
    const secret = "hidden-source-literal";
    const evidence = "a.txt lacks the required title";
    const blocker =
      form === "plain text"
        ? evidence
        : {
            id: "missing-title",
            source: form === "secret source" ? secret : "AC-[redacted]",
            family: "new",
            evidence,
            verify: "Read the rendered title",
            writes: ["unauthorized.ts"],
          };
    const caseInBrief = (prompt: string) =>
      prompt.match(
        /Unclassified F\d+ \(no shared source\)\n- (F\d+\/[a-z][a-z0-9-]*) /u,
      )?.[1];
    for (const proof of [
      "failed bytes",
      "approval only",
      "family only",
      "observed fix",
    ]) {
      const reviewed: string[] = [];
      let repairRef: string | undefined;
      const f = fixture("tiers", {
        reviewReply: (live, cwd, prompt) => {
          const tree = seam.trees.get(cwd)!;
          reviewed.push(tree.head);
          const fixed = tree.files.get("a.txt") === "Title";
          const ref = caseInBrief(prompt);
          expect(ref).toBe(repairRef);
          const reply =
            !fixed && !(ref && proof === "failed bytes")
              ? { approved: false, blockingIssues: [blocker] }
              : {
                  approved: true,
                  blockingIssues: [],
                  ...(proof === "family only" && {
                    closedFamilies: [ref?.split("/")[0]],
                  }),
                  ...(((fixed && proof === "observed fix") ||
                    proof === "failed bytes") && {
                    verifiedCases: [{ ref, evidence: "a.txt renders Title" }],
                  }),
                };
          return selectedReview(live, reply, [secret]);
        },
      });
      f.o.secrets = () => [secret];
      const worker = f.engine.runner.worker.bind(f.engine.runner);
      f.engine.runner.worker = async (...args) => {
        const [, cwd, name, prompt] = args;
        expect(prompt).not.toContain(secret);
        expect(prompt).not.toContain("unauthorized.ts");
        if (
          args[7] === "diagnosis" &&
          prompt.includes(
            "Final review did not independently verify every open case",
          )
        )
          throw new Error("unverified title");
        const before = seam.trees.get(cwd)!.files.get("a.txt")!;
        const result = await worker(...args);
        if (args[7] === "implementation" && name.startsWith("repair-")) {
          repairRef = caseInBrief(prompt);
          expect(repairRef).toBeTruthy();
          expect(repairRef).not.toContain("missing-title");
          expect(prompt).toContain(evidence);
          const tree = seam.trees.get(cwd)!;
          tree.files.set("a.txt", proof === "failed bytes" ? before : "Title");
          if (proof === "failed bytes") tree.dirty.delete("a.txt");
        }
        return result;
      };
      if (proof === "observed fix") {
        await f.execute();
        expect(f.d.acceptance?.candidate).toBe(reviewed[1]);
        expect(f.d.acceptance?.checks).toHaveLength(2);
        expect(f.d.acceptance?.review).toBe(
          f.run.steps.filter((s) => s.kind === "review").at(-1)!.id,
        );
        expect(f.run.mergedCommit).toBe(reviewed[1]);
      } else {
        await expect(f.execute()).rejects.toThrow("unverified title");
        expect(f.run.verification).toBeUndefined();
        expect(f.d.acceptance).toBeNull();
        expect(f.run.mergedCommit).toBeNull();
        expect(seam.refs.get(BRANCH)).toBe(f.base);
        expect(f.live.verification.reviewLedger!.briefForReview([])).toContain(
          repairRef,
        );
      }
      expect(reviewed).toHaveLength(2);
      expect(reviewed[0] === reviewed[1]).toBe(proof === "failed bytes");
      expect(f.events.filter((e) => e === "diagnosis")).toHaveLength(1); // prose has no direct write authority
      expect(f.live.verification.reviewLedger!.snapshot()).toMatchObject({
        families: [{ source: "agreement" }],
        sourceCycles: [],
      });
      expect(JSON.stringify([...f.records.values()])).not.toContain(secret);
    }
  },
);

it("a final approval with a family summary but no independent case receipt cannot release the candidate", async () => {
  const f = fixture("tiers", {
    reviewReply: (_live, cwd) =>
      JSON.stringify(
        seam.trees.get(cwd)!.files.get("a.txt") ===
          "partial outputs through attempt 1"
          ? {
              approved: false,
              summary: "gap",
              blockingIssues: [
                {
                  id: "gap",
                  source: "rule",
                  evidence: "a.txt still has the old value",
                  verify: "the value changed",
                  writes: ["a.txt", "src/private-literal.ts"],
                },
              ],
            }
          : {
              approved: true,
              summary: "fixed",
              closedFamilies: ["F01"],
              blockingIssues: [],
            },
      ),
  });
  f.o.secrets = () => ["private-literal"];
  const worker = f.engine.runner.worker.bind(f.engine.runner);
  f.engine.runner.worker = (...args) => {
    expect(args[3]).not.toContain("private-literal");
    if (
      args[7] === "diagnosis" &&
      args[3].includes(
        "Final review did not independently verify every open case: F01/gap",
      )
    )
      throw new Error("withheld final receipt");
    return worker(...args);
  };
  await expect(f.execute()).rejects.toThrow("withheld final receipt");
  expect(f.events.filter((e) => e === "diagnosis")).toHaveLength(1);
  const rejected = f.run.steps.find(
    (s) => s.kind === "review" && s.status === "rejected",
  )!;
  expect(
    f.records.get(
      f.engine.store.path(
        f.run.id,
        `results/${hash(rejected.id)}.process.json`,
      ),
    ),
  ).toMatchObject({ findingSources: ["rule"] });
  const repair = f.prompts.find((p) =>
    p.includes("Original failure to resolve"),
  )!;
  expect(repair).toContain("Source rule\n- F01/gap");
  expect(repair).toContain(
    "a.txt still has the old value | Close: the value changed",
  );
  expect(
    f.live.verification
      .reviewLedger!.openFamilies()[0]
      .openCases.map((c) => c.id),
  ).toEqual(["gap"]);
  expect(f.run.verification).toBeUndefined();
  expect(f.d.acceptance).toBeNull();
  expect(f.run.mergedCommit).toBeNull();
});

it("a follower locked onto another runtime or model is not landed with the leader, and the first incompatible offer truncates the group", async () => {
  const first = fixture("zero-edit-learn");
  const queue = first.engine.merge.queue;
  const second = fixture("zero-edit-learn", {
    queue,
    landings: first.engine.merge.landings,
  });
  const third = fixture("zero-edit-learn", {
    queue,
    landings: first.engine.merge.landings,
  });
  // The second is locked onto a runtime the leader is not; the third onto a
  // model the second is not (on the second's runtime): each group truncates
  // at its first incompatible offer, in arrival order.
  const runtime = { projectTrusted: true } as WorkerRuntime;
  (second.live as any).runtime = runtime;
  (third.live as any).runtime = runtime;
  third.live.execution.model = {
    sourceSelectionId: "controlled",
    provider: "controlled",
    model: "controlled",
    api: "openai-responses",
    thinking: "low",
  };
  const ahead = await queue.enter(
    laneKey("a".repeat(64), BRANCH),
    randomUUID(),
    queue.ticket(),
    new AbortController().signal,
  );
  const a = first.execute();
  await vi.waitFor(() => expect(ahead.waiting()).toBe(1));
  const b = second.execute();
  await vi.waitFor(() => expect(ahead.waiting()).toBe(2));
  const c = third.execute();
  await vi.waitFor(() => expect(ahead.waiting()).toBe(3));
  ahead.release();
  await Promise.all([a, b, c]);
  // Nobody was landed with anybody: one landing each, in arrival order, no
  // group record anywhere.
  expect(first.events.filter((e) => e === "replay")).toHaveLength(0);
  for (const f of [first, second, third]) {
    expect(f.events.filter((e) => e.startsWith("land"))).toEqual(["land:ff"]);
    expect(f.d.acceptance).not.toHaveProperty("group");
    expect(f.d.candidate).toBe(f.run.mergedCommit);
    expect(f.d.integration).toMatchObject({
      status: "applied",
      after: f.run.mergedCommit,
    });
  }
  expect(seam.refs.get(BRANCH)).toBe(third.run.mergedCommit);
  expect(queue.busy).toBe(false);
});

it("a group landing whose worktree cannot move back after the branch moved keeps the leader's landed record, not the pre-group one", async () => {
  const first = fixture("zero-edit-learn");
  const queue = first.engine.merge.queue;
  const second = fixture("zero-edit-learn", {
    queue,
    landings: first.engine.merge.landings,
  });
  const ahead = await queue.enter(
    laneKey("a".repeat(64), BRANCH),
    randomUUID(),
    queue.ticket(),
    new AbortController().signal,
  );
  const a = first.execute();
  await vi.waitFor(() => expect(ahead.waiting()).toBe(1));
  const b = second.execute();
  await vi.waitFor(() => expect(ahead.waiting()).toBe(2));
  // The leader's worktree cannot be checked out of the group's tip once the
  // branch has moved; the forced checkout the cleanup uses still can.
  seam.detachFail = first.d.worktreeRoot;
  ahead.release();
  await expect(a).rejects.toThrow();
  await b;
  const own = first.run.mergedCommit,
    tip = second.run.mergedCommit;
  expect(own).not.toBe(tip);
  expect(seam.refs.get(BRANCH)).toBe(tip);
  // The leader's terminal state is the landed one, as if adopted: its own
  // commit, its own group record, and the integration pointing at its own
  // commit, not the group's tip.
  expect(first.d.candidate).toBe(own);
  expect(first.d.acceptance).toMatchObject({
    candidate: own,
    group: { run: first.run.id, tip },
  });
  expect(first.d.integration).toMatchObject({
    status: "applied",
    after: own,
  });
  expect(first.live.verification.accepted).toEqual({
    candidate: own,
    base: first.d.binding.target.head,
    record: first.d.acceptance,
  });
  expect(seam.trees.get(first.d.worktreeRoot)!.head).toBe(own);
  // The follower settled as landed on its own commit of the group.
  expect(second.d.integration).toMatchObject({ status: "applied", after: tip });
  expect(second.d.acceptance).toMatchObject({
    candidate: tip,
    group: { run: first.run.id, tip },
  });
  expect(seam.trees.get(second.d.worktreeRoot)!.head).toBe(tip);
  expect(queue.busy).toBe(false);
});

it("a branch that cannot take a landing just now is waited for, without holding its turn, and then landed", async () => {
  const f = fixture("zero-edit-learn");
  seam.busy = `${BRANCH} is being rebased in ${f.root}`;
  const pause = f.engine.lander.pause.bind(f.engine.lander);
  let turnWhileWaiting: unknown = "unset";
  f.engine.lander.pause = async (...args) => {
    turnWhileWaiting = f.live.landing.turn;
    expect(f.run.notice).toContain("is being rebased");
    expect(f.run.phase).toBe("integrating");
    await pause(...args);
  };
  await f.execute();
  expect(turnWhileWaiting).toBeUndefined();
  expect(f.events.indexOf("wait")).toBeLessThan(f.events.indexOf("land:ff"));
  expect(f.events.filter((e) => e === "land:ff")).toHaveLength(1);
  expect(f.d.integration.status).toBe("applied");
});

it("a deleted branch is never recreated: the verified result is delivered on the task branch", async () => {
  const f = fixture("zero-edit-learn");
  const learn = f.engine.knowledge.learn.bind(f.engine.knowledge);
  vi.spyOn(f.engine.knowledge, "learn").mockImplementation(
    async (live, cwd, p, port) => {
      await learn(live, cwd, p, port);
      seam.refs.delete(BRANCH);
    },
  );
  await f.execute();
  expect(seam.refs.has(BRANCH)).toBe(false);
  expect(f.run.mergedCommit).toBeNull();
  // Verification went on without a branch to compare against.
  expect(f.counts().reviews).toBe(1);
  expect(f.d.integration).toMatchObject({
    status: "branch",
    reason: expect.stringMatching(
      /^Completed, not merged into main: refs\/heads\/main no longer exists\. The verified result is commit /u,
    ),
  });
  expect(seam.refs.get(f.d.taskBranch)).toBe(f.d.candidate);
  expect(f.cleanup).not.toHaveBeenCalled();
});

it("a fast-forward Git refuses is waited on with Git's own words, and tried again once the checkout lets it through", async () => {
  const f = fixture("zero-edit-learn");
  // Something saved after the checkout was looked at: Git refuses over it.
  seam.trees.get(f.root)!.dirty.add("blocked.txt");
  const waits: string[] = [];
  f.engine.lander.pause = async () => {
    waits.push(f.run.notice);
    // Nothing moved, and nothing is reported as merged meanwhile.
    expect(seam.refs.get(BRANCH)).toBe(f.base);
    expect(f.run.mergedCommit).toBeNull();
    expect(f.d.integration.status).toBe("pending");
    expect(
      f.records.get(
        resolve("/controlled-records", "runs", f.run.id, "landing.json"),
      ),
    ).toMatchObject({ status: "abandoned" });
    seam.trees.get(f.root)!.dirty.delete("blocked.txt");
  };
  await f.execute();
  expect(waits).toHaveLength(1);
  expect(waits[0]).toContain(
    `Waiting to land on ${BRANCH}: Git did not fast-forward ${f.root} (would be overwritten)`,
  );
  expect(f.events.filter((e) => e === "land:ff")).toHaveLength(2);
  expect(seam.refs.get(BRANCH)).toBe(f.run.mergedCommit);
  expect(f.d.integration.status).toBe("applied");
  expect(f.d.cleanup.status).toBe("removed");
});

it("a cancellation or an unknown outcome is reported as what it is, never as a delivery on the task branch", async () => {
  const unknown = fixture("unknown");
  await expect(unknown.execute()).rejects.toThrow("could not be read back");
  expect(unknown.d.integration.status).toBe("unknown");
  expect(seam.refs.get(unknown.d.taskBranch)).not.toBe(unknown.base);

  seam.missing = false;
  const canceled = fixture("zero-edit-learn");
  seam.trees.get(canceled.root)!.dirty.add("a.txt");
  const integrate = canceled.engine.lander.integrate.bind(
    canceled.engine.lander,
  );
  vi.spyOn(canceled.engine.lander, "integrate").mockImplementation(
    async (...args) => {
      canceled.live.abort.abort();
      return integrate(...args);
    },
  );
  await expect(canceled.execute()).rejects.toThrow();
  expect(canceled.d.integration.status).not.toBe("branch");
  expect(seam.refs.get(canceled.d.taskBranch)).toBe(canceled.base);
});

it("baseline repair can expand the original scope and deliver without another approval", async () => {
  const f = fixture("baseline-scope");
  await f.execute();
  expect(f.run.scope).toContain("test/fixture.ts");
  const revisions = [...f.records.entries()]
    .filter(([path]) => path.includes("revisions/"))
    .map(([, value]) => value);
  expect(revisions).toEqual([
    expect.objectContaining({
      stage: "baseline",
      decision: expect.objectContaining({
        level: "replan",
        scope: ["test/fixture.ts"],
      }),
    }),
  ]);
  expect(f.events.indexOf("baseline-repair")).toBeLessThan(
    f.events.indexOf("implementation"),
  );
  expect(f.events.filter((event) => event === "diagnosis")).toHaveLength(1);
  expect(f.workspaces).toHaveLength(1);
  expect(
    f.run.steps.some(
      (step) => step.kind === "check" && step.status === "failed",
    ),
  ).toBe(true);
  expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
  expect(
    seam.trees
      .get(f.d.binding.target.checkoutRoot)!
      .files.get("test/fixture.ts"),
  ).toBe("environment-independent fixture");
});

it.each(["partial", "check-repair", "unparseable", "rejected"])(
  "adaptive %s recovery preserves one branch, with no fixed repair quota or new approval",
  async (mode) => {
    const f = fixture(mode);
    await f.execute();
    expect(f.run.revision).toBeGreaterThanOrEqual(
      ["partial", "check-repair"].includes(mode) ? 3 : 1,
    );
    expect(f.workspaces).toHaveLength(1);
    expect(f.events.filter((e) => e.startsWith("land"))).toHaveLength(1);
    for (const id of f.d.acceptance!.checks)
      expect(f.run.steps.find((s) => s.id === id)?.status).toBe("completed");
    expect(f.d.acceptance?.review).toBe(
      f.run.steps.filter((s) => s.kind === "review").at(-1)?.id,
    );
  },
);

it.each(["review-change", "cancel"])(
  "%s does not land or clean",
  async (mode) => {
    const f = fixture(mode);
    await expect(f.execute()).rejects.toThrow();
    expect(f.events.some((e) => e.startsWith("land"))).toBe(false);
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.run.mergedCommit).toBeNull();
    expect(seam.refs.get(BRANCH)).toBe(f.base);
  },
);

it("a branch that cannot be read back after it was moved is never reported as landed and never moved again", async () => {
  const f = fixture("unknown");
  await expect(f.execute()).rejects.toThrow("unknown");
  expect(f.run.mergedCommit).toBeNull();
  expect(f.d.integration.status).toBe("unknown");
  expect(f.events.filter((e) => e.startsWith("land"))).toHaveLength(1);
  expect(f.cleanup).not.toHaveBeenCalled();
  // The intent is all a restart will know: the branch may have moved.
  expect(
    f.records.get(
      resolve("/controlled-records", "runs", f.run.id, "landing.json"),
    ),
  ).toMatchObject({ status: "intent", branch: BRANCH, before: f.base });
});

it("Cancel during the noninterruptible landing keeps the actual commit but starts no later work", async () => {
  const f = fixture("cancel-in-landing");
  await expect(f.execute()).rejects.toThrow("canceled");
  expect(f.run.mergedCommit).toBe(f.d.candidate);
  expect(seam.refs.get(BRANCH)).toBe(f.d.candidate);
  expect(f.d.integration.status).toBe("applied");
  expect(f.cleanup).not.toHaveBeenCalled();
});

it("delivery read projections redact current secrets without rewriting retained evidence", () => {
  const f = fixture(),
    secret = "newly-known-private-literal";
  f.d.integration.reason = `Retained diagnostic ${secret}`;
  f.o.secrets = () => [secret];
  const projected = f.engine.queries.projectDelivery(f.run);
  expect(projected.delivery?.integration.reason).toContain("[redacted]");
  expect(JSON.stringify(projected)).not.toContain(secret);
  expect(f.d.integration.reason).toContain(secret);
});

it("crash recovery settleInterrupted marks unknown, distinguishes confirmed checkpoints from unconfirmed ref intents and says when a landing had started", () => {
  const f = fixture();
  const at = (name: string) =>
    resolve("/controlled-records", "runs", f.run.id, name);
  f.records.set(at("state.json"), f.run);
  f.records.set(at("checkpoints.json"), {
    checkpoints: [
      {
        seq: 1,
        ref: `refs/cadence/runs/${f.run.id}/checkpoints/1`,
        oid: "2".repeat(40),
        kind: "dev",
        status: "confirmed",
      },
      {
        seq: 2,
        ref: `refs/cadence/runs/${f.run.id}/checkpoints/2`,
        oid: "3".repeat(40),
        kind: "delivery",
        status: "intent",
      },
    ],
  });
  f.engine.store.settleInterrupted(f.run.id);
  const settled = f.records.get(at("state.json")) as WorkflowRun;
  expect(settled.status).toBe("unknown");
  expect(settled.notice).toContain("Confirmed checkpoints: 1");
  expect(settled.notice).toContain("Unconfirmed private ref intent(s)");
  expect(settled.notice).toContain(
    `refs/cadence/runs/${f.run.id}/checkpoints/2`,
  );
  // A run that was only waiting its turn had moved nothing.
  expect(settled.notice).not.toContain("landing");

  const g = fixture();
  const of = (name: string) =>
    resolve("/controlled-records", "runs", g.run.id, name);
  g.run.phase = "integrating";
  g.records.set(of("state.json"), g.run);
  g.records.set(of("landing.json"), {
    branch: BRANCH,
    before: "1".repeat(40),
    after: "4".repeat(40),
    worktree: null,
    status: "intent",
  });
  g.engine.store.settleInterrupted(g.run.id);
  expect((g.records.get(of("state.json")) as WorkflowRun).notice).toContain(
    `A landing had started: ${BRANCH} may already be at 444444444444 (it was at 111111111111).`,
  );

  // The branch had moved and uncommitted changes were being carried over:
  // where they are as they were is the first thing the user has to know.
  const c = fixture();
  const in_ = (name: string) =>
    resolve("/controlled-records", "runs", c.run.id, name);
  const backup = `refs/cadence/wip-backup/${c.run.id}`;
  c.records.set(in_("state.json"), c.run);
  c.records.set(in_("landing.json"), {
    branch: BRANCH,
    before: "1".repeat(40),
    after: "4".repeat(40),
    worktree: c.root,
    backup: { ref: backup, oid: "5".repeat(40) },
    status: "carrying",
  });
  c.engine.store.settleInterrupted(c.run.id);
  expect((c.records.get(in_("state.json")) as WorkflowRun).notice).toContain(
    `${BRANCH} was moved to 444444444444, and the uncommitted changes in ${c.root} to files that landing changed were being carried over when Cadence stopped: a file that was not written back yet shows the delivered version. As they were before: ${backup}`,
  );

  // A journal that cannot be read says so instead of implying nothing moved.
  const h = fixture();
  const on = (name: string) =>
    resolve("/controlled-records", "runs", h.run.id, name);
  h.records.set(on("state.json"), h.run);
  h.records.set(on("landing.json"), { status: "intent", branch: BRANCH });
  h.engine.store.settleInterrupted(h.run.id);
  expect((h.records.get(on("state.json")) as WorkflowRun).notice).toContain(
    `The record of this run's landing could not be read: ${BRANCH} may or may not have been moved.`,
  );
});

it("zero-edit learn() STILL reuses exact C0 check evidence when managed knowledge store (live.managed) is enabled", async () => {
  const f = fixture("zero-edit-learn");
  vi.spyOn(f.engine.knowledge, "storeDeliverable").mockResolvedValue(true);
  await f.execute();
  expect(f.live.knowledge.managed).toBe(true);
  // Even though scope expanded with KNOWLEDGE_SCOPE in learn(), zero-edit C0
  // reuse succeeds and the review's source identity matches the full scope.
  expect(f.counts().candidateChecks).toBe(1);
  expect(f.counts().reviews).toBe(1);
  expect(f.events.filter((e) => e === "seal")).toHaveLength(1);
  expect(f.d.integration.status).toBe("applied");
});

it("Stage 4 pre-review checkpoint never leaks onto target branch; Stage 5 seals a real delivery commit with the goal message", async () => {
  const f = fixture("tiers");
  f.engine.store.readCheckTimings = () =>
    recordCheckTiming(
      { version: 1, checks: {} },
      "bun run e2e",
      HEAVY_PRE_REVIEW_MS + 1000,
    );
  await f.execute();
  expect(f.events.filter((e) => e.startsWith("check:"))).toEqual([
    "check:unit",
    "check:unit",
    "check:browser",
  ]);
  expect(seam.trees.get(f.engine.store.cwd)?.message).toBe(
    `Cadence: ${f.live.proposal!.plan.goal}`,
  );
  expect(seam.trees.get(f.engine.store.cwd)?.message).not.toContain(
    "pre-review",
  );
  const cpRecord = f.records.get(
    resolve("/controlled-records", "runs", f.run.id, "checkpoints.json"),
  ) as { checkpoints: { kind: string; oid: string; status: string }[] };
  expect(cpRecord.checkpoints).toContainEqual(
    expect.objectContaining({
      kind: "dev",
      status: "deleted",
    }),
  );
  expect(cpRecord.checkpoints).toContainEqual(
    expect.objectContaining({
      kind: "delivery",
      oid: f.run.mergedCommit,
      status: "deleted",
    }),
  );
});

it("boundedPrompt guarantees worker prompts stay within 32 KiB even with huge prefix, evidence and suffix", () => {
  const f = fixture();
  const prefix = `Header\n${"P".repeat(28000)}`;
  const evidence = `Evidence\n${"E".repeat(12000)}`;
  const suffix = `\nSuffix\n${"S".repeat(6000)}`;
  const result = f.engine.runner.boundedPrompt(prefix, evidence, suffix);
  expect(Buffer.byteLength(result)).toBeLessThanOrEqual(32768);
  expect(f.engine.runner.evidenceBudget(32000, 1000)).toBe(0);
});

it("a replay clears the review's delta base and the C0 evidence, so neither spans the commits the branch gained", async () => {
  const f = fixture("zero-edit-learn");
  const candidateCwd = f.d.worktreeRoot;
  const sealed = "2".repeat(40);
  seam.trees.set(candidateCwd, {
    head: sealed,
    branch: "",
    detached: true,
    parent: f.base,
    message: `Cadence: ${f.live.proposal!.plan.goal}`,
    files: new Map([["a.txt", "mine"]]),
    dirty: new Set(),
  });
  f.d.workspace = { head: sealed, state: "ready", mode: "detached" };
  f.d.candidate = sealed;
  seam.refs.set(`refs/cadence/runs/${f.run.id}/checkpoints/1`, sealed);
  await f.live.delivery!.pinCheckpoint(
    sealed,
    "delivery",
    async () => ({}) as never,
  );
  f.live.verification.lastReviewedCandidate = sealed;
  f.live.verification.c0Checks = {
    candidate: sealed,
    tree: "a".repeat(40),
    source: "old-source",
    revision: 0,
    scope: ["a.txt"],
    steps: [],
    expected: 1,
    waived: new Set(),
  };
  const frontier = "9".repeat(40);
  seam.refs.set(BRANCH, frontier);
  const head = await f.engine.merge.candidate(
    f.live,
    candidateCwd,
    f.live.proposal!,
    ["a.txt"],
  );
  expect(head).not.toBe(sealed);
  expect(f.d.candidate).toBe(head);
  expect(f.live.delivery!.candidateBase()).toBe(frontier);
  expect(f.live.verification.lastReviewedCandidate).toBeUndefined();
  expect(f.live.verification.c0Checks).toBeUndefined();
  // What the replay staged on the branch's head is committed and sealed
  // there like any other candidate.
  expect(f.events).toEqual(["onto", "replay", "commit", "seal"]);
});

it("verifyAndRepair stops honestly on ReviewLedger exhaustedFamilies after 2 failed architectural replan routes without a 3rd replan", async () => {
  const f = fixture();
  let diagnoses = 0;
  let reviewRound = 0;
  const origWorker = f.engine.runner.worker.bind(f.engine.runner);
  f.engine.runner.worker = async (
    live,
    cwd,
    name,
    prompt,
    readonly,
    version,
    roots,
    kind,
  ) => {
    if (kind === "diagnosis") {
      diagnoses++;
      const step = f.engine.runner.step(live, name, "diagnosis", randomUUID());
      const failed = [...f.run.steps]
        .reverse()
        .find((s) => ["failed", "rejected"].includes(s.status))!;
      const text = JSON.stringify({
        action: "continue",
        level: "replan",
        cause: `architectural replan ${diagnoses}`,
        evidence: [failed.id],
        strategy: `distinct route ${diagnoses}`,
        work: [
          {
            title: `replan-work-${diagnoses}`,
            instructions: "rewrite architecture",
            writes: ["a.txt"],
          },
        ],
      });
      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 0,
        text,
        output: "",
        truncated: false,
      };
      f.engine.runner.finishStep(live, step, result);
      return { result, step, report: null };
    }
    if (kind === "review") {
      reviewRound++;
      const step = f.engine.runner.step(live, name, "review", randomUUID());
      const text = JSON.stringify({
        approved: false,
        summary: `Still broken round ${reviewRound}`,
        blockingIssues: [
          {
            id: `bug-${reviewRound}`,
            source: "AC-1",
            family: reviewRound === 1 ? "new" : "F01",
            ...(reviewRound === 1 ? { familySummary: "Persistent bug" } : {}),
            evidence: `Fails on round ${reviewRound}`,
            verify: "Must pass AC-1",
            writes: ["a.txt"],
          },
        ],
      });
      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 0,
        text,
        output: "",
        truncated: false,
      };
      f.engine.runner.finishStep(live, step, result);
      return { result, step, report: null };
    }
    return origWorker(live, cwd, name, prompt, readonly, version, roots, kind);
  };
  await expect(f.execute()).rejects.toThrow(
    /Review convergence exhausted after 2 architectural replan routes for F01/i,
  );
  // Exactly 2 architectural replan diagnoses ran; no 3rd replan was dispatched!
  expect(diagnoses).toBe(2);
  expect(f.events.some((e) => e.startsWith("land"))).toBe(false);
  expect(f.cleanup).not.toHaveBeenCalled();
});

// The renderer stops at its first unsupported surface. A shared default fixes
// every surface; a local override only lets it reach the next one.
async function renderDelivery(
  fix: "rule" | "example",
  unclearWrites = false,
  scheduling: {
    slow?: boolean;
    settledReport?: boolean;
    preReview?: boolean;
    fastFailure?: boolean;
    mixedSources?: boolean;
    sibling?: boolean;
    duringFeedback?: (f: ReturnType<typeof fixture>, cwd: string) => void;
    only?: "fast" | "heavy";
  } = {},
) {
  const f = fixture("tiers");
  if (scheduling.only)
    f.live.proposal!.plan.checks = f.live.proposal!.plan.checks.filter(
      (c) => c.tier === scheduling.only,
    );
  if (scheduling.preReview)
    f.engine.store.readCheckTimings = () =>
      recordCheckTiming(
        { version: 1, checks: {} },
        "bun run e2e",
        HEAVY_PRE_REVIEW_MS,
      );
  const trace: {
    candidate: string;
    body: string;
    step: string;
    action: string;
  }[] = [];
  const launch = f.engine.runner.run.bind(f.engine.runner);
  f.engine.runner.run = async (...args) => {
    const [live, cwd, op] = args;
    const result = await launch(...args);
    if (!("check" in op)) return result;
    const tree = seam.trees.get(cwd)!;
    const body = tree.files.get("a.txt")!;
    trace.push({
      candidate: tree.head,
      body,
      step: live.run.steps.at(-1)!.id,
      action: op.check.name,
    });
    if (op.check.name === "landed meanwhile: sibling")
      expect(args[3]?.cwdRelative).toBe("other");
    if (op.check.tier === "heavy")
      return {
        ...result,
        durationMs: scheduling.slow ? HEAVY_PRE_REVIEW_MS : 25,
      };
    if (scheduling.fastFailure && JSON.parse(body).invalid)
      return {
        ...result,
        outcome: "failed",
        exitCode: 1,
        output: "a.txt:1:1 invalid configuration",
      };
    return result;
  };
  const worker = f.engine.runner.worker.bind(f.engine.runner);
  const surfaces = ["header", "transcript", "clipped-message", "inspector"];
  const findings: string[] = [];
  const audits: string[] = [];
  const reviewPrompts = new Map<string, string>();
  const repairsAfter = new Map<string, string>();
  type Roles = {
    defaultRole: string;
    overrides: Record<string, string>;
    invalid?: boolean;
    missingCaption?: boolean;
  };
  const role = (config: Roles, surface: string) =>
    config.overrides[surface] ?? config.defaultRole;
  f.engine.runner.worker = async (...args) => {
    const [live, cwd, name, prompt, , , , kind] = args;
    if (kind !== "review" && kind !== "implementation") return worker(...args);
    const tree = seam.trees.get(cwd)!;
    if (
      scheduling.settledReport &&
      kind === "implementation" &&
      findings.length === 2
    ) {
      // A real page boundary falls between the first rejection and final settlement.
      for (let i = 0; i < 256; i++)
        f.engine.runner.step(live, "earlier-work", "git").status = "completed";
    }
    const step = f.engine.runner.step(live, name, kind, randomUUID());
    args[10]?.(step);
    step.timing!.startedAt = Date.now();
    let text: string;
    let report: { status: "completed"; summary: string } | null = null;
    if (kind === "implementation") {
      let config: Roles = { defaultRole: "body", overrides: {} };
      if (name.startsWith("repair-")) {
        const last = findings.at(-1)!;
        config = JSON.parse(tree.files.get("a.txt")!);
        if (config.invalid) {
          // A deterministic fast failure has its own check-repair handoff.
          expect(prompt).toContain("invalid configuration");
          delete config.invalid;
        } else {
          repairsAfter.set(last, prompt);
          expect(prompt).toContain("Source AC-1");
          expect(prompt).toContain(`F01/${last} [this review;`);
          expect(prompt).toContain("adjacent or reverse input");
          if (prompt.includes("Rule-wide audit (once per open source cycle)")) {
            expect(prompt).toContain(`Audit Source AC-1\n- F01/${last}`);
            expect(prompt).toContain(`${last} rendered with role body`);
            expect(prompt).toContain(
              `Close: Check the rendered ${last} role is label`,
            );
            audits.push(step.id);
          }
          if (fix === "rule") config.defaultRole = "label";
          else config.overrides[last] = "label";
          if (scheduling.sibling && last === "transcript") {
            const frontier = "f".repeat(40);
            seam.refs.set(BRANCH, frontier);
            f.engine.merge.landings.add(
              laneKey(f.d.binding.target.repositoryIdentity, BRANCH),
              {
                commit: frontier,
                paths: ["a.txt"],
                cwdRelative: "other",
                checks: [{ name: "sibling", command: "verify-sibling" }],
              },
            );
          }
          if (scheduling.mixedSources)
            config.missingCaption = last === "header";
          if (scheduling.fastFailure && last === "transcript")
            config.invalid = true;
        }
      }
      tree.files.set("a.txt", JSON.stringify(config));
      tree.dirty.add("a.txt");
      report = { status: "completed", summary: "Updated role configuration" };
      text = JSON.stringify(report);
    } else {
      expect(f.events).not.toContain("land:ff");
      expect(tree.head).toBe(f.d.candidate);
      expect(tree.dirty.size).toBe(0);
      const body = tree.files.get("a.txt")!;
      const config: Roles = JSON.parse(body);
      const feedback = name.startsWith("review-pre-heavy-");
      reviewPrompts.set(step.id, prompt);
      trace.push({
        candidate: tree.head,
        body,
        step: step.id,
        action: feedback ? "feedback" : "review",
      });
      if (feedback) {
        expect(f.d.acceptance).toBeNull();
        expect(f.run.verification).toBeUndefined();
        expect(prompt).toContain("Checks still NOT RUN: browser");
        expect(prompt).toContain(
          trace
            .filter((e) => e.candidate === tree.head && e.action === "unit")
            .at(-1)!.step,
        );
        expect(prompt.includes("This is Stage 4 code pre-review")).toBe(
          !!scheduling.preReview,
        );
        scheduling.duringFeedback?.(f, cwd);
      }
      const id = surfaces.find((s) => role(config, s) !== "label");
      const prev = findings.at(-1);
      if (prev) expect(prompt).toContain(`F01/${prev}`);
      text = JSON.stringify({
        approved: !id,
        summary: id
          ? `Renderer stopped at ${id}`
          : "All surfaces use the label role",
        blockingIssues: id
          ? [
              {
                id,
                family: prev ? "F01" : "new",
                source: "AC-1",
                evidence: `${id} rendered with role ${role(config, id)}`,
                verify: `Check the rendered ${id} role is label`,
                writes: unclearWrites ? [] : ["a.txt"],
              },
              ...(config.missingCaption
                ? [
                    {
                      id: "caption",
                      source: "AC-2",
                      family: "new",
                      evidence: "Missing required caption text",
                      verify: "Check the caption text",
                      writes: ["a.txt"],
                    },
                  ]
                : []),
            ]
          : [],
        verifiedCases: [
          ...(prev && role(config, prev) === "label"
            ? [
                {
                  ref: `F01/${prev}`,
                  evidence: `The rendered ${prev} now uses label from a.txt`,
                },
              ]
            : []),
          ...(scheduling.mixedSources &&
          findings.includes("transcript") &&
          !config.missingCaption &&
          (!feedback || scheduling.preReview)
            ? [{ ref: "F02/caption", evidence: "Caption text is present" }]
            : []),
        ],
        ...(scheduling.mixedSources &&
          feedback &&
          id === "clipped-message" && {
            evidence: [
              {
                acceptance: "AC-1",
                kind: "fact",
                scope: "locator",
                summary: "Clipped renderer entry point",
                refs: [
                  { path: "test/clipped-renderer.ts", symbol: "drawClipped" },
                ],
              },
            ],
          }),
        ...(scheduling.mixedSources &&
          !prev && {
            evidence: ["AC-1", "AC-3"].map((acceptance) => ({
              acceptance,
              kind: "fact",
              scope: "behavior",
              summary: `${acceptance} historical behavior`,
              refs: [{ path: "a.txt" }],
              dependsOn: [`test/${acceptance}.ts`],
            })),
          }),
      });
      if (id) findings.push(id);
    }
    const result = {
      outcome: "completed" as const,
      closed: true,
      exitCode: 0,
      signal: null,
      durationMs: 0,
      output: "",
      truncated: false,
      text,
    };
    f.engine.runner.finishStep(live, step, result);
    return { result, step, report };
  };
  if (scheduling.settledReport) {
    f.engine.assertStartable = async () => {};
    vi.spyOn(RunEnvironment.prototype, "forWorkspace").mockReturnValue(
      temporaryEnvironment(process.env.TMPDIR!),
    );
    f.run.diagnostics = {
      owner: OWNER_RUNTIME,
      acceptedAt: Date.now() - 2000,
      acquiredAt: null,
      settledAt: null,
    };
    const p = f.live.proposal!;
    await f.engine.execute(f.live, {
      action: "execute",
      proposalId: p.id,
      digest: p.digest,
      grant: randomUUID(),
    });
    expect(f.run.status, f.run.notice).toBe("completed");
  } else await f.execute();
  expect(f.d.acceptance?.candidate).toBe(f.run.mergedCommit);
  expect(f.events).toContain("land:ff");
  return { ...f, findings, audits, trace, reviewPrompts, repairsAfter };
}

it("verified prior cases and new surfaces in one family stay blocked until the final exact candidate passes", async () => {
  const f = await renderDelivery("example");
  expect(f.findings).toEqual([
    "header",
    "transcript",
    "clipped-message",
    "inspector",
  ]);
  expect(f.events).not.toContain("diagnosis");
  const reviews = f.run.steps.filter(
    (s) => s.kind === "review" && s.status === "rejected",
  );
  expect(reviews).toHaveLength(4);
  const repairs = f.run.steps.filter(
    (s) => s.kind === "implementation" && s.id.startsWith("repair-"),
  );
  expect(f.audits).toEqual([repairs[1].id]);
  expect(
    f.live.verification.reviewLedger!.snapshot().sourceCycles,
  ).toMatchObject([
    {
      source: "AC-1",
      triggers: [
        {
          round: 2,
          reviewStep: reviews[1].id,
          reasons: ["verified-replacement"],
          replaced: ["F01/header"],
        },
      ],
      handoff: {
        round: 2,
        step: repairs[1].id,
        kind: "repair",
        cases: ["F01/transcript"],
      },
      completedRepairs: reviews.map((s, i) => ({
        reviewStep: s.id,
        revision: i + 1,
      })),
    },
  ]);
});

it("on identical defective bytes a slow full gate loses heavy launches that pre-heavy counterexample feedback avoids", async () => {
  const control = await renderDelivery("example");
  const gated = await renderDelivery("example", false, { slow: true });
  const heavy = (run: typeof control) =>
    run.trace.filter((e) => e.action === "browser");
  expect(gated.findings).toEqual(control.findings);
  expect(heavy(control)).toHaveLength(5);
  expect(heavy(gated)).toHaveLength(3);
  for (const feedback of gated.trace.filter(
    (e) => e.action === "feedback" && e.candidate !== gated.run.mergedCommit,
  )) {
    expect(
      control.trace
        .filter((e) => e.body === feedback.body)
        .map((e) => e.action),
    ).toEqual(["unit", "browser", "review"]);
    expect(
      gated.trace
        .filter((e) => e.candidate === feedback.candidate)
        .map((e) => e.action),
    ).toEqual(["unit", "feedback"]);
    const i = gated.run.steps.findIndex((s) => s.id === feedback.step);
    expect(gated.run.steps[i]).toMatchObject({ status: "rejected" });
    expect(gated.run.steps[i + 1]).toMatchObject({
      id: expect.stringMatching(/^browser-/),
      status: "not-run",
      exitCode: null,
      text: expect.stringContaining(feedback.step),
    });
  }
  const good = gated.trace.filter(
    (e) => e.candidate === gated.run.mergedCommit,
  );
  expect(good.map((e) => e.action)).toEqual([
    "unit",
    "feedback",
    "browser",
    "review",
  ]);
  expect(gated.d.acceptance).toMatchObject({
    candidate: good[0].candidate,
    checks: [good[0].step, good[2].step],
    review: good[3].step,
  });
});

it("a recurrence-only worker gets just the recurring source; the combined and final reviews keep their full handoff", async () => {
  for (const preReview of [false, true]) {
    const f = await renderDelivery("example", false, {
      slow: true,
      mixedSources: true,
      preReview,
    });
    const feedback = f.trace.find((e) => e.action === "feedback")!;
    const prompt = f.reviewPrompts.get(feedback.step)!;
    expect(prompt).toContain("F01/transcript");
    expect(prompt).toContain("discriminating adjacent cases");
    const receipt = f.records.get(
      f.engine.store.path(
        f.run.id,
        `results/${hash(feedback.step)}.process.json`,
      ),
    );
    expect(receipt).toMatchObject({
      purpose: preReview ? "combined-pre-review" : "recurrence-review",
      sources: preReview ? ["AC-1", "AC-2"] : ["AC-1"],
    });
    if (preReview) {
      expect(prompt).toContain("F02/caption");
      expect(prompt).toContain("AC-3 historical behavior");
    } else {
      expect(prompt).toContain("AC-1 historical behavior");
      expect(prompt).toContain("test/AC-1.ts");
      expect(prompt).not.toMatch(
        /AC-2|AC-3|Missing required caption|F02\/caption/u,
      );
    }
    // This pointer first appears in the feedback worker output, not the
    // blocker, its closing condition, the fast check or an earlier review.
    const ref = "test/clipped-renderer.ts#drawClipped";
    expect(prompt).not.toContain(ref);
    expect(f.repairsAfter.get("clipped-message")).toContain(ref);
    expect(f.run.steps.find((s) => s.id === feedback.step)?.status).toBe(
      "rejected",
    );
    expect(
      f.run.steps[f.run.steps.findIndex((s) => s.id === feedback.step) + 1],
    ).toMatchObject({ status: "not-run", exitCode: null });
    expect(f.d.acceptance!.candidate).not.toBe(feedback.candidate);
    expect(f.d.acceptance!.review).not.toBe(feedback.step);
    const final = f.reviewPrompts.get(f.d.acceptance!.review!)!;
    expect(final).toContain("Verify EVERY requirement");
    expect(final).toContain("AC-3 historical behavior");
    if (!preReview) expect(final).toContain("F02/caption");
  }
});

it("a check canceled before shell admission is scheduled, not a heavy launch", async () => {
  const f = fixture("tiers");
  vi.spyOn(HostCapacity.prototype, "run").mockImplementationOnce(async () => {
    f.live.abort.abort();
    throw new Error("canceled in queue");
  });
  await expect(
    f.engine.runner.check(
      f.live,
      f.root,
      f.live.proposal!.plan.checks[1],
      "queued",
    ),
  ).rejects.toThrow("canceled in queue");
  const step = f.run.steps[0];
  f.engine.store.writePrivateReport(f.live, f.live.proposal!.plan, []);
  expect(
    f.records.get(f.engine.store.path(f.run.id, "report.json")),
  ).toMatchObject({
    steps: [
      { id: step.id, status: "canceled", started: false, exitCode: null },
    ],
  });
  expect(
    f.records.get(
      f.engine.store.path(f.run.id, `results/${hash(step.id)}.process.json`),
    ),
  ).toMatchObject({ tier: "heavy" });
  expect(f.counts().candidateChecks).toBe(0);
});

it("reconciles the settled private report with actual launches across step pages, including the gate before any source was known", async () => {
  const f = await renderDelivery("example", false, {
    slow: true,
    settledReport: true,
  });
  const get = (name: string) =>
    f.records.get(f.engine.store.path(f.run.id, name));
  const report = get("report.json") as {
    stepIndex: { archived: number; total: number; pageSize: number };
    steps: ReturnType<typeof reportStep>[];
    timing: {
      acceptedAt: number;
      acquiredAt: number;
      settledAt: number;
      elapsedMs: number;
    };
  };
  const { owner: _owner, ...timing } = f.run.diagnostics!;
  expect(report).toMatchObject({
    status: "completed",
    phase: "finished",
    mergedCommit: f.run.mergedCommit,
    timing,
  });
  expect(report.timing.settledAt).toBeGreaterThanOrEqual(
    report.timing.acquiredAt,
  );
  expect(report.timing.acquiredAt).toBeGreaterThan(report.timing.acceptedAt);
  expect(report.timing.elapsedMs).toBe(
    report.timing.settledAt - report.timing.acceptedAt,
  );
  expect(report.stepIndex.archived).toBeGreaterThan(0);
  const steps = [...report.steps];
  for (let i = 0; i < report.stepIndex.archived; i += report.stepIndex.pageSize)
    steps.push(...f.engine.store.stepPage(f.run.id, i).map(reportStep));
  expect(new Set(steps.map((s) => s.id)).size).toBe(report.stepIndex.total);
  const rows = steps.flatMap((step) => {
    const receipt = get(`results/${hash(step.id)}.process.json`) as
      | StepProcess
      | undefined;
    return receipt ? [{ step, receipt }] : [];
  });
  const source = "AC-1";
  const related = rows.filter(
    ({ receipt: r }) =>
      r.sources?.includes(source) ||
      r.observation?.findings.some((f) => f.source === source) ||
      r.observation?.closed.some((c) => c.source === source),
  );
  const reviews = related.filter((r) => r.receipt.evidence);
  const rejections = reviews.filter((r) => r.step.status === "rejected");
  expect(rejections).toHaveLength(f.findings.length);
  expect(
    related
      .filter((r) => r.receipt.purpose === "repair" && r.step.started)
      .map((r) => r.receipt.triggerSteps?.[0])
      .sort(),
  ).toEqual(rejections.map((r) => r.step.id).sort());
  expect(reviews.map((r) => r.step.id).sort()).toEqual(
    f.trace
      .filter((e) => ["feedback", "review"].includes(e.action))
      .map((e) => e.step)
      .sort(),
  );
  const checks = new Set(reviews.flatMap((r) => r.receipt.evidence!.checks));
  const heavy = rows.filter(
    (r) =>
      r.receipt.tier === "heavy" &&
      (r.receipt.sources?.includes(source) || checks.has(r.step.id)),
  );
  const started = heavy.filter((r) => r.step.started === true);
  expect(started.map((r) => r.step.id).sort()).toEqual(
    f.trace
      .filter((e) => e.action === "browser")
      .map((e) => e.step)
      .sort(),
  );
  const initial = started.find((r) => !r.receipt.triggerSteps)!;
  expect(initial.receipt.sources).toBeUndefined();
  expect(
    rejections.find((r) => r.receipt.observation?.round === 1)?.receipt,
  ).toMatchObject({
    candidate: initial.receipt.candidate,
    evidence: {
      checks: expect.arrayContaining([initial.step.id]),
      reusedC0: true,
    },
  });
  expect(
    heavy
      .filter((r) => r.step.status === "not-run")
      .map((r) => r.receipt.skipped),
  ).toEqual([
    expect.objectContaining({ reason: "feedback-gate" }),
    expect.objectContaining({ reason: "feedback-gate" }),
  ]);
  for (const { step } of started)
    expect(get(`results/${hash(step.id)}.json`)).toMatchObject({
      result: { durationMs: HEAVY_PRE_REVIEW_MS },
    });
  for (const body of [report, ...rows.map((r) => r.receipt)]) {
    expect(JSON.stringify(body)).not.toMatch(
      /rendered with role|controlled native evidence/,
    );
  }
});

it("merges an owed Stage 4 pre-review and recurrence recheck on C0 without a duplicate checkpoint fast or review", async () => {
  const f = await renderDelivery("example", false, {
    slow: true,
    preReview: true,
    sibling: true,
  });
  expect(f.trace.map((e) => e.action)).toEqual([
    "unit",
    "review",
    "unit",
    "review", // initial pre-review checkpoints
    "unit",
    "landed meanwhile: sibling",
    "feedback",
    "unit",
    "landed meanwhile: sibling",
    "feedback", // rejected candidates sealed on the absorbed main
    "unit",
    "landed meanwhile: sibling",
    "feedback",
    "browser",
    "review", // heavy on C0, final review after learn
  ]);
  expect(f.run.steps.filter((s) => s.status === "not-run")).toHaveLength(2);
  expect(f.live.verification.c0Checks?.candidate).toBe(f.run.mergedCommit);
  expect(
    f.trace.slice(-5).every((e) => e.candidate === f.run.mergedCommit),
  ).toBe(true);
});

it("a change during readonly pre-heavy feedback invalidates the round instead of using the verdict", async () => {
  let interrupted: ReturnType<typeof fixture> | undefined;
  await expect(
    renderDelivery("example", false, {
      slow: true,
      duringFeedback(f, cwd) {
        interrupted = f;
        seam.trees.get(cwd)!.dirty.add("a.txt");
      },
    }),
  ).rejects.toThrow("candidate changed");
  const f = interrupted!;
  expect(f.run.steps.at(-1)).toMatchObject({
    status: "not-run",
    id: expect.stringMatching(/^browser-/),
  });
  expect(f.d.acceptance).toBeNull();
  expect(f.run.mergedCommit).toBeNull();
  expect(f.live.verification.c0Checks).toBeUndefined();
  expect(f.events).not.toContain("land:ff");
});

it("a gating fast failure on a targeted repair starts neither the source recheck nor heavy", async () => {
  for (const preReview of [true, false]) {
    const f = await renderDelivery("example", false, {
      preReview,
      slow: true,
      fastFailure: true,
    });
    const bad = f.trace.filter((e) => JSON.parse(e.body).invalid);
    expect(bad.map((e) => e.action)).toEqual(["unit"]);
    expect(bad[0].candidate).not.toBe(f.run.mergedCommit);
    const fixedFast = f.trace[f.trace.indexOf(bad[0]) + 1];
    expect(fixedFast.candidate).not.toBe(bad[0].candidate);
    expect(JSON.parse(bad[0].body)).toEqual({
      ...JSON.parse(fixedFast.body),
      invalid: true,
    });
    const successor = f.trace.filter(
      (e) => e.candidate === fixedFast.candidate,
    );
    expect(successor.map((e) => e.action)).toEqual(["unit", "feedback"]);
    const feedback = f.run.steps.findIndex((s) => s.id === successor[1].step);
    expect(f.run.steps[feedback]).toMatchObject({
      status: "rejected",
      text: expect.stringContaining("clipped-message"),
    });
    expect(f.run.steps[feedback + 1]).toMatchObject({
      id: expect.stringMatching(/^browser-/),
      status: "not-run",
      exitCode: null,
    });
    const good = f.trace.filter((e) => e.candidate === f.run.mergedCommit);
    expect(good.map((e) => e.action)).toEqual([
      "unit",
      "feedback",
      "browser",
      "review",
    ]);
    expect(f.d.acceptance).toMatchObject({
      checks: [good[0].step, good[2].step],
      review: good[3].step,
    });
    const i = f.run.steps.findIndex((s) => s.id === bad[0].step);
    expect(f.run.steps[i].status).toBe("failed");
    expect(f.run.steps[i + 1]).toMatchObject({
      id: expect.stringMatching(/^browser-/),
      status: "not-run",
      exitCode: null,
    });
    const receipt = (id: string) =>
      f.records.get(
        f.engine.store.path(f.run.id, `results/${hash(id)}.process.json`),
      ) as StepProcess;
    const checkRepair = f.run.steps
      .map((s) => receipt(s.id))
      .find(
        (r) =>
          r?.purpose === "repair" && r.failureEvidence?.includes(bad[0].step),
      )!;
    expect(checkRepair.sources).toBeUndefined();
    expect(
      f.live.verification
        .reviewLedger!.snapshot()
        .sourceCycles![0].completedRepairs.map((r) => r.revision),
    ).not.toContain(checkRepair.revision);
    expect(receipt(successor[1].step).triggerSteps).toEqual(
      receipt(bad[0].step).triggerSteps,
    );
    expect(receipt(successor[1].step).evidence?.checks).toEqual([
      fixedFast.step,
    ]);
  }
});

it.each(["fast", "heavy"] as const)(
  "single-tier %s repairs have no extra round of feedback",
  async (only) => {
    const f = await renderDelivery("example", false, { slow: true, only });
    expect(f.trace.filter((e) => e.action === "feedback")).toEqual([]);
    expect(f.trace.filter((e) => e.action === "review")).toHaveLength(5);
  },
);

it.each([false, true])(
  "one rule repair covers every surface, including diagnosed repair with unclear write hints (%s)",
  async (unclearWrites) => {
    const f = await renderDelivery("rule", unclearWrites);
    expect(f.findings).toEqual(["header"]);
    expect(
      f.run.steps.filter(
        (s) => s.kind === "implementation" && s.id.startsWith("repair-"),
      ),
    ).toHaveLength(1);
    expect(f.events.filter((e) => e === "diagnosis")).toHaveLength(
      unclearWrites ? 1 : 0,
    );
    const rejected = f.run.steps.find((s) => s.status === "rejected")!;
    for (const s of f.run.steps.filter((s) => s.kind === "diagnosis"))
      expect(
        f.records.get(
          f.engine.store.path(f.run.id, `results/${hash(s.id)}.process.json`),
        ),
      ).toMatchObject({
        purpose: "diagnosis",
        sources: ["AC-1"],
        triggerSteps: [rejected.id],
      });
  },
);

it("persist throws on journal write failure instead of silently mutating without intent", () => {
  const f = fixture();
  f.engine.store.write = () => {
    throw new Error("disk full");
  };
  expect(() =>
    f.engine.store.persist("/controlled-records/runs/x/checkpoints.json", {
      checkpoints: [],
    }),
  ).toThrow("disk full");
});

it("learn() recovery repairs preserve kind 'knowledge' (shell-free isolation)", async () => {
  const f = fixture("zero-edit-learn");
  const kinds: string[] = [];
  let knowledgeAttempts = 0;
  const origWorker = f.engine.runner.worker.bind(f.engine.runner);
  f.engine.runner.worker = async (
    live,
    cwd,
    name,
    prompt,
    readonly,
    version,
    roots,
    kind,
    stepLabel,
  ) => {
    if (name.startsWith("project-knowledge") || name.startsWith("repair-")) {
      kinds.push(`${stepLabel ?? name}:${kind}`);
      knowledgeAttempts++;
      if (knowledgeAttempts === 1) {
        const step = f.engine.runner.step(
          live,
          stepLabel ?? name,
          kind ?? "knowledge",
          randomUUID(),
        );
        const report = { status: "blocked" as const, summary: "Need retry" };
        const result = {
          outcome: "completed" as const,
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 0,
          text: JSON.stringify(report),
          output: "",
          truncated: false,
        };
        f.engine.runner.finishStep(live, step, result, undefined, report);
        return { result, step, report };
      }
    }
    return origWorker(
      live,
      cwd,
      name,
      prompt,
      readonly,
      version,
      roots,
      kind,
      stepLabel,
    );
  };
  await f.execute();
  const repairEntries = kinds.filter((k) => k.startsWith("repair-"));
  expect(repairEntries.length).toBeGreaterThan(0);
  expect(repairEntries.every((k) => k.endsWith(":knowledge"))).toBe(true);
});

it("a held follower canceled during the leader's landing still records its carried commit and group acceptance consistently", async () => {
  const f = fixture("zero-edit-learn");
  const commit = "c".repeat(40);
  const parent = f.base;
  const acceptance = {
    candidate: commit,
    tree: "b".repeat(40),
    planDigest: f.live.proposal!.digest,
    contextDigest: "a".repeat(64),
    checks: ["c1"],
    review: "r1",
    group: { run: randomUUID(), tip: commit },
  };
  await f.engine.runner.gitStep(f.live, f.root, "worktree-integration", (run) =>
    f.live.delivery!.create(run),
  );
  f.live.abort.abort({ source: "user", reason: "late-cancel" });
  await f.engine.lander.adoptLanding(f.live, f.d.worktreeRoot, {
    commit,
    parent,
    acceptance,
    size: 2,
  });
  expect(f.run.mergedCommit).toBe(commit);
  expect(f.d.candidate).toBe(commit);
  expect(f.d.acceptance).toEqual(acceptance);
  expect(f.live.notes.join("\n")).toContain("Landed together with 1 other");
});

it("Workflows.run honors uninterruptible:true even when live.abort already fired, while normal runs still refuse", async () => {
  const f = fixture("zero-edit-learn");
  let currentChecks = 0;
  let runningChecks = 0;
  f.engine.store.current = () => {
    currentChecks++;
  };
  f.engine.store.assertRunning = () => {
    runningChecks++;
    throw new Error("aborted");
  };
  const runMethod = WorkflowRunner.prototype.run;
  f.live.abort.abort();
  await expect(
    runMethod.call(f.engine.runner, f.live, f.root, { git: ["--version"] }),
  ).rejects.toThrow("aborted");
  expect(runningChecks).toBe(1);
  expect(currentChecks).toBe(0);
  // With uninterruptible:true, run() calls current() instead of assertRunning();
  // verify it passes the guard (fails later only because the mock lacks owner.trackCheck).
  await expect(
    runMethod.call(
      f.engine.runner,
      f.live,
      f.root,
      { git: ["--version"] },
      { uninterruptible: true },
    ),
  ).rejects.not.toThrow("aborted");
  expect(currentChecks).toBe(1);
  expect(runningChecks).toBe(1);
});

it("recordGitStep attempt() and move() accept real runProcess nonzero exit (outcome:'failed', closed:true, exitCode:N) as settled answers while rejecting timeout/unknown", async () => {
  const f = fixture("zero-edit-learn");
  await f.engine.runner.gitStep(f.live, f.root, "worktree-integration", (run) =>
    f.live.delivery!.create(run),
  );
  // 1. recordGitStep attempt() must accept outcome:"failed", closed:true, exitCode:1 (e.g. git cherry-pick conflict)
  f.engine.runner.run = async () => ({
    outcome: "failed",
    closed: true,
    exitCode: 1,
    signal: null,
    durationMs: 1,
    text: "conflict",
    output: "CONFLICT (content): Merge conflict in a.txt",
    truncated: false,
  });
  const got = await f.engine.runner.gitStep(
    f.live,
    f.d.worktreeRoot,
    "conflict-attempt",
    async (_git, attempt) => {
      const picked = await attempt(["cherry-pick", "--no-commit", "HEAD"]);
      return picked.exitCode;
    },
  );
  expect(got).toBe(1);
  expect(f.run.steps.at(-1)?.status).toBe("completed");

  // 2. recordGitStep attempt() must still reject non-settled outcomes like timeout
  f.engine.runner.run = async () => ({
    outcome: "timeout",
    closed: true,
    exitCode: null,
    signal: "SIGTERM",
    durationMs: 1,
    text: "timed out",
    output: "",
    truncated: false,
  });
  await expect(
    f.engine.runner.gitStep(
      f.live,
      f.d.worktreeRoot,
      "timeout-attempt",
      async (_git, attempt) => attempt(["cherry-pick", "--no-commit", "HEAD"]),
    ),
  ).rejects.toThrow(/timeout/i);

  // 3. move() must return { refused } when git merge --ff-only exits nonzero with outcome:"failed"
  const head = f.base;
  const candidate = "c".repeat(40);
  f.engine.merge.branchHead = async () => head;
  f.engine.runner.run = async () => ({
    outcome: "failed",
    closed: true,
    exitCode: 128,
    signal: null,
    durationMs: 1,
    text: "failed",
    output:
      "error: Your local changes to the following files would be overwritten by merge",
    truncated: false,
  });
  const moved = await f.engine.lander.move(
    f.live,
    candidate,
    head,
    { kind: "fast-forward", worktree: f.root },
    ["a.txt"],
  );
  expect(moved).toEqual({
    refused:
      "error: Your local changes to the following files would be overwritten by merge",
  });
});
