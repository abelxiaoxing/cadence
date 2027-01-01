/** The delivery engine against a real repository: several deliveries on one
 * repository, each with a real candidate worktree, a real repository lease
 * and the real landing queue. Every Git command and every declared build or
 * check command really runs; only model replies are supplied by the tests. */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckoutGate } from "../../src/service/checkout-gate.ts";
import type { ExecutionContext } from "../../src/service/contracts/models.ts";
import type {
  WorkflowBuild,
  WorkflowCheck,
  WorkflowProposal,
  WorkflowRun,
} from "../../src/service/contracts/workflow.ts";
import { ServiceCoordination } from "../../src/service/coordination.ts";
import { HostCapacity } from "../../src/service/host-capacity.ts";
import { LandingLog, MergeQueue } from "../../src/service/merge-queue.ts";
import { RepositoryCoordination } from "../../src/service/repository-coordination.ts";
import { RunEnvironment } from "../../src/service/run-environment.ts";
import { runnerInputs } from "../../src/service/workflow-acceptance.ts";
import {
  deliveryObservation,
  WorkflowDelivery,
} from "../../src/service/workflow-delivery.ts";
import { deliveryTarget } from "../../src/service/workflow-git.ts";
import type {
  Landed,
  Live,
  Offer,
  Taken,
} from "../../src/service/workflows/types.ts";
import { plan } from "./workflow-plan.ts";
import { createWorkflowStack, livePhases } from "./workflow-stack.ts";

const IDENTITY = [
  "-c",
  "user.name=Delivery fixture",
  "-c",
  "user.email=fixture@example.invalid",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "merge.conflictStyle=zdiff3",
];

const OK = {
  outcome: "completed" as const,
  closed: true,
  signal: null,
  durationMs: 0,
  text: "",
  truncated: false,
};

export interface DeliveryOptions {
  /** The run's write scope. */
  scope?: string[];
  build?: WorkflowBuild[];
  checks?: WorkflowCheck[];
  /** Optional subdirectory relative to repo root for execution.cwd. */
  executionSubdir?: string;
}

export function repository(branchName = "main") {
  const BRANCH = "refs/heads/" + branchName;
  const home = mkdtempSync(join(tmpdir(), "delivery-engine-"));
  const root = join(home, "repo"),
    state = join(home, "state");
  mkdirSync(root);
  mkdirSync(state, { mode: 0o700 });
  const gitAt = (cwd: string, ...args: string[]) =>
    execFileSync("git", [...IDENTITY, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" },
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const git = (...args: string[]) => gitAt(root, ...args);
  git("init", "-q", "-b", branchName);
  writeFileSync(join(root, "a.txt"), "one\ntwo\nthree\nfour\nfive\n");
  writeFileSync(join(root, "b.txt"), "b\n");
  writeFileSync(join(root, ".gitignore"), "ignored/\n");
  git("add", "-A");
  git("commit", "-qm", "baseline");
  const coordination = new ServiceCoordination(root, state),
    epoch = randomUUID();
  const owner = {
    state: "idle" as const,
    lease: { assert() {}, registration: { epoch } },
    quarantine() {
      throw new Error("the fixture owner was quarantined");
    },
  };
  const gate = new CheckoutGate(owner);
  const queue = new MergeQueue<Offer, Taken>();
  const landings = new LandingLog<Landed>();
  const hostCapacity = new HostCapacity();
  const active = new Map<string, Live>();

  /** One delivery of `goal`, admitted now: its baseline is the branch's head. */
  const delivery = (goal: string, options: DeliveryOptions = {}) => {
    const id = randomUUID();
    const execCwd = options.executionSubdir
      ? join(root, options.executionSubdir)
      : root;
    const execution: ExecutionContext = {
      cwd: execCwd,
      checkoutRoot: root,
      model: null,
      version: {
        epoch,
        accessGeneration: 1,
        configRev: 1,
        catalogId: randomUUID(),
      },
    };
    const base = git("rev-parse", BRANCH);
    const view = deliveryObservation(
      {
        target: deliveryTarget(root, { head: base, branch: BRANCH }),
      },
      join(state, "cadence-worktrees-v1", "fixture"),
      id,
      goal,
    );
    const definition = {
      ...plan(),
      acceptanceKind: "command" as const,
      goal,
      build: options.build ?? [],
      checks: options.checks ?? [{ name: "present", command: "test -f a.txt" }],
    };
    const proposal: WorkflowProposal = {
      id: randomUUID(),
      epoch,
      cwd: execCwd,
      checkoutRoot: root,
      digest: "d".repeat(64),
      observation: "a".repeat(64),
      model: execution.version,
      plan: definition,
    };
    const run: WorkflowRun = {
      id,
      epoch,
      goal,
      status: "running",
      phase: "implementing",
      steps: [],
      revision: 0,
      scope: options.scope ?? ["a.txt", "b.txt"],
      notice: "",
      mergedCommit: null,
      humanReviewed: false,
      execution,
      delivery: view,
    };
    const records = new Map<string, string>();
    const resources = new RepositoryCoordination(
      coordination,
      root,
      epoch,
      id,
      () => {},
      () => {},
    );
    const workflow = new WorkflowDelivery(view, resources, () => {});
    const live = {
      run,
      execution,
      proposal,
      abort: new AbortController(),
      delivered: new Set<string>(),
      notes: [] as string[],
      delivery: workflow,
      ...livePhases({
        landing: {
          landed: landings.mark(
            `${view.binding.target.repositoryIdentity}\0${BRANCH}`,
          ),
        },
      }),
    } as unknown as Live;
    active.set(id, live);
    /** What the stand-in workers were asked, in order. */
    const asked: { kind: string; prompt: string; writes?: string[] }[] = [];
    const verified: string[] = [];
    live.environment = new RunEnvironment(
      state,
      root,
      () => {},
      () => {},
    );
    /** Every shell command that really ran, with where. */
    const commands: { cwd: string; command: string }[] = [];
    const hooks: {
      /** Edit the isolated copy on a repair request. */
      repair?: (work: {
        prompt: string;
        writes: string[];
        cwd: string;
      }) => void;
      verified?: () => void;
    } = {};
    const stack = createWorkflowStack({
      cwd: root,
      root: join(state, "records"),
      active,
      hostCapacity,
      queue,
      landings,
      o: {
        owner,
        gate,
        secrets: () => [],
        coordination: {
          stateHome: state,
          store: coordination.store,
          files: {
            read: (path: string) =>
              records.has(path)
                ? { bytes: Buffer.from(records.get(path) as string) }
                : undefined,
            create: (path: string, body: string) => {
              records.set(path, body);
              return {};
            },
            replace: (path: string, _expected: unknown, body: string) => {
              records.set(path, body);
              return {};
            },
          },
        },
      },
    });
    const { workflows: engine, store, runner, verifier, lander } = stack;
    const verify = verifier.verifyCandidate.bind(verifier);
    verifier.verifyCandidate = async (...args) => {
      const result = await verify(...args);
      if (args[3]) verified.push(args[3]);
      hooks.verified?.();
      return result;
    };
    store.save = () => {};
    store.assertRunning = () => {
      if (live.abort.signal.aborted) throw new Error("canceled");
    };
    store.confirmedLinks = () => [];
    store.executionCwd = (targetLive, cwd, cwdRelative) => {
      if (cwdRelative !== undefined)
        return cwdRelative ? join(cwd, cwdRelative) : cwd;
      if (targetLive.execution.cwd === root) return cwd;
      return join(cwd, targetLive.execution.cwd.slice(root.length + 1));
    };
    /** Every Git and shell command of the engine, really run. */
    runner.run = async (targetLive, cwd, operation, runOptions = {}) => {
      if (!runOptions.uninterruptible && targetLive.abort.signal.aborted)
        throw new Error("canceled");
      const runCwd =
        "check" in operation
          ? store.executionCwd(targetLive, cwd, runOptions.cwdRelative)
          : cwd;
      if ("check" in operation)
        commands.push({ cwd: runCwd, command: operation.check.command });
      const done =
        "check" in operation
          ? spawnSync(
              operation.argv?.[0] ??
                (process.platform === "win32" ? "sh" : "/bin/sh"),
              operation.argv?.slice(1) ?? ["-c", operation.check.command],
              {
                cwd: runCwd,
                encoding: "utf8",
              },
            )
          : spawnSync("git", [...IDENTITY, ...operation.git], {
              cwd,
              encoding: "utf8",
              env: {
                ...process.env,
                ...(runOptions.index
                  ? { GIT_INDEX_FILE: runOptions.index }
                  : {}),
              },
            });
      return {
        ...OK,
        outcome: done.status === 0 ? "completed" : "failed",
        exitCode: done.status,
        output: `${done.stdout}${done.stderr}`.trim(),
      };
    };
    runner.worker = async (
      _live,
      cwd,
      name,
      prompt,
      _ro,
      _version,
      _roots,
      kind,
      _label,
      submit,
    ) => {
      const writes = live.landing.merging?.paths ?? [];
      asked.push({ kind: "repair", prompt, writes });
      if (!hooks.repair || !submit) throw Error("unexpected repair");
      const step = runner.step(live, name, kind, randomUUID());
      hooks.repair({ prompt, writes, cwd });
      const report = { status: "completed" as const, summary: "repaired" };
      await submit(JSON.stringify(report), []);
      const result = { ...OK, exitCode: 0, output: "", text: "" };
      runner.finishStep(live, step, result, undefined, report);
      return { result, step, report };
    };
    /** A worker sent to edit files of a worktree other than the candidate. */
    runner.implementation = async (_live, cwd, name, prompt) => {
      asked.push({ kind: "implementation", prompt });
      const step = runner.step(live, name, "implementation", randomUUID());
      if (!hooks.repair)
        throw new Error(`unexpected worker: ${prompt.slice(0, 400)}`);
      hooks.repair({ prompt, writes: [], cwd });
      runner.finishStep(live, step, { ...OK, exitCode: 0, output: "" });
      return step;
    };

    const cwd = view.worktreeRoot;
    return {
      id,
      live,
      engine,
      view,
      cwd,
      base,
      proposal,
      records,
      asked,
      verified,
      commands,
      hooks,
      async create() {
        workflow.prepareHome();
        await runner.gitStep(live, root, "worktree-integration", (run) =>
          workflow.create(run),
        );
        return cwd;
      },
      /** Isolated landing tests begin at a fixed command baseline. */
      accept: () => {
        live.routing.acceptance ??= {
          tests: [],
          frozenFiles: {},
          digest: "b".repeat(64),
          runner: runnerInputs(cwd, store.cwdRelative(live), definition),
        };
        return verifier.verifyAndRepair(live, cwd, proposal);
      },
      land: () => lander.land(live, cwd, proposal),
      /** The landing, and what the engine does when nothing can be landed. */
      async deliver(): Promise<void> {
        try {
          await lander.land(live, cwd, proposal);
        } catch (error) {
          if (!(await lander.deliverOnBranch(live, cwd, error))) throw error;
        }
      },
      head: () => gitAt(cwd, "rev-parse", "HEAD"),
    };
  };
  return {
    home,
    root,
    state,
    git,
    gitAt,
    gate,
    queue,
    landings,
    delivery,
    BRANCH,
  };
}
