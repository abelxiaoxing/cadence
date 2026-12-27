/** One readonly planning worker lifetime. Only failed submissions spend a correction;
 * source inspection and SDK model-request retries are not planning attempts. */
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { EpicLedger, GoalContract } from "./service/contracts/epic.ts";
import type { WorkflowPlan } from "./service/contracts/workflow.ts";
import { diagnosticText } from "./verification-diagnostics.ts";

export const ROUTE_REFUSALS = { consecutive: 3, total: 8 } as const;
export const ROUTE_INPUT_BYTES = 65536;

export interface WaveRoutePromptInput {
  plan: WorkflowPlan;
  reserved: readonly string[];
  head?: string;
  branch?: string;
  contract?: GoalContract;
  epic?: EpicLedger;
}

/** Build a fresh clean-context wave route-planning prompt combining the Goal
 * Contract, structured Epic/Wave progress ledger (never prior verbose chat
 * transcripts), current repository HEAD state, and 3-stage DAG / writeScope /
 * Red-Green / protectedTestPaths instructions. */
export function buildWaveRoutePrompt(input: WaveRoutePromptInput): string {
  const { plan, reserved, head, branch, epic } = input;
  const contract = input.contract ?? epic?.contract ?? plan.contract;
  const lines: string[] = [
    "Plan the execution route for this approved delivery agreement in a fresh clean context.",
    "Include test, fixture and document paths in each task's write scope. Use `after` for actual dependencies. A single cohesive task is fine when parallelism is unnecessary.",
  ];

  if (contract || epic) {
    lines.push(
      "Structure multi-task waves into up to 3 strict stages (`stage` defaults to 1 when omitted):",
      "- `stage: 0` (optional serial contract/skeleton): shared types, schemas, interfaces or stubs; runs sequentially and integrates onto the checkpoint before any Stage 1 task starts.",
      "- `stage: 1` (parallel multi-worktree dev): 2..N tasks with pairwise-disjoint `writeScope.allow` running concurrently in isolated detached worktrees; place shared hotspot files (`README.md`, root configs, shared index/router registrations) in `denyHotspots` / route `hotspots`.",
      "- `stage: 2` (optional serial integration): runs sequentially on the integration worktree after all Stage 1 tasks integrate to wire shared entrypoints and hotspot files.",
      "For each task provide `writeScope: { allow, denyHotspots? }` and executable `acceptance: { redBaseline?, greenCriteria, protectedTestPaths? }` where applicable. Global protectedTestPaths lock existing regressions for every task. Lock newly created tests only in downstream tasks, never globally or for their creator.",
      'Optional redBaseline probes run before edits. Give description, command as direct argv (e.g. ["node","test/check.mjs"]), expectedExitCode (default 1) and outputAssertions: {mustMatch:["expected 5 got 0"]} with a regex specific to the missing behavior. No shell quoting or observed verdict. Omit when no reliable probe exists. greenCriteria.command remains shell text.',
    );
  }

  const payload: Record<string, unknown> = {
    ...(head ? { head } : {}),
    ...(branch ? { branch } : {}),
    areas: plan.areas,
    documents: plan.documents,
    checks: plan.checks,
    testFile: plan.testFile,
    testFiles: plan.testFiles,
    reserved,
  };

  if (contract) {
    payload.goalContract = {
      goal: contract.goal,
      contractDigest: contract.contractDigest,
      delivery: contract.delivery,
      installs: contract.installs,
      milestones: contract.milestones,
      nonGoals: contract.nonGoals,
      limits: contract.limits,
      spec: contract.spec.slice(0, 4096),
    };
  }

  if (epic) {
    const activeWave = epic.waves[epic.currentWave];
    payload.progressLedger = {
      epicId: epic.epicId,
      targetBranch: epic.targetBranch,
      currentWave: epic.currentWave,
      activeMilestones: activeWave?.milestoneIds ?? [],
      completedWaves: epic.waves
        .filter((w) => w.status === "merged" || w.status === "done")
        .map((w) => ({
          index: w.index,
          milestoneIds: w.milestoneIds,
          status: w.status,
          checkpointCommit: w.checkpointCommit,
        })),
    };
  }

  lines.push(JSON.stringify(payload));
  return lines.join("\n");
}

export class RouteSession {
  private failures = 0;
  private repeated = 0;
  private previous = "";
  private remindedAt = -1;
  private args: unknown;
  private accepted = false;
  private last = "";
  stop = "";

  private readonly secrets: readonly string[];

  constructor(secrets: readonly string[]) {
    this.secrets = secrets;
  }

  observe(event: AgentEvent): void {
    if (
      event.type === "tool_execution_start" &&
      event.toolName === "cadence_route"
    ) {
      this.args = event.args;
      this.accepted = false; // A replacement invalidates the preceding submission.
    }
    if (
      event.type !== "tool_execution_end" ||
      event.toolName !== "cadence_route"
    )
      return;
    this.accepted = !event.isError;
    if (!event.isError) {
      this.previous = "";
      this.repeated = 0;
    } else {
      const first = event.result?.content?.[0];
      // SDK validation errors append the entire input after the field diagnostics.
      // Never keep it in a correction prompt, fingerprint or worker diagnostic.
      const reason =
        typeof first?.text === "string"
          ? first.text.split("\n\nReceived arguments:", 1)[0]
          : "Route submission refused";
      this.last = diagnosticText(reason, 512, this.secrets);
      const tasks = (this.args as { tasks?: { id?: unknown }[] } | null)?.tasks;
      // Use the first violated field/rule, not the rest of an SDK error list or
      // the current size of an over-budget value. A changed task is distinct.
      const issue =
        this.last.match(
          /^Validation failed for tool [^\n]+:\n\s*- ([^\n]+)/u,
        )?.[1] ?? this.last;
      const key = issue
        .replace(/\bis \d+ bytes; at most /gu, "exceeds byte limit ")
        .replace(/tasks(?:\[(\d+)\]|\.(\d+))(?=[.\s:]|$)/gu, (path, a, b) => {
          const id = Array.isArray(tasks) && tasks[Number(a ?? b)]?.id;
          return typeof id === "string" && /^[a-z][a-z0-9-]{0,47}$/u.test(id)
            ? `task(${id})`
            : path;
        });
      this.repeated = key === this.previous ? this.repeated + 1 : 1;
      this.previous = key;
      this.failures++;
      if (
        this.repeated >= ROUTE_REFUSALS.consecutive ||
        this.failures >= ROUTE_REFUSALS.total
      )
        this.stop = `Route planning stopped after ${this.failures} refused submissions (${this.repeated} consecutive matching refusals). ${this.last}`;
    }
    this.args = undefined;
  }

  /** After a normally settled prompt only. Never resend the original question. */
  correction(): string | undefined {
    if (this.accepted || this.stop) return;
    if (this.remindedAt === this.failures) {
      this.stop = this.failures
        ? `No corrected route submitted. ${this.last}`
        : "No cadence_route call arrived after the submission reminder.";
      return;
    }
    this.remindedAt = this.failures;
    return this.failures
      ? `Correct the refused cadence_route call using the work already done: ${this.last}`
      : "Use cadence_route to submit the complete route you have planned; the final prose is not a submission.";
  }
}

/** The owner can keep a submission pending while checking the files, then
 * return the next authorized assignment to this same Pi session. No command,
 * authority or check verdict is supplied by the worker. */
export interface EngineerTurn {
  prompt: string;
  writes?: string[];
  protected: string[];
}
export type OwnerFeedback = string | null | EngineerTurn;
export function routeCheckClient(
  channel: NodeJS.Process,
  unavailable: () => void,
) {
  let sequence = 0;
  return (
    text: string,
    signal?: AbortSignal,
  ): Promise<EngineerTurn | undefined> =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      let settled = false;
      const cleanup = () => {
        settled = true;
        channel.off("message", receive);
        channel.off("disconnect", lost);
        signal?.removeEventListener("abort", canceled);
      };
      const canceled = () => {
        cleanup();
        reject(new Error("Route check canceled"));
      };
      const lost = () => {
        if (settled) return;
        cleanup();
        unavailable();
        reject(new Error("Route check unavailable"));
      };
      const receive = (raw: unknown) => {
        const reply = raw as {
          kind?: unknown;
          id?: unknown;
          objection?: unknown;
          next?: EngineerTurn;
        } | null;
        if (reply?.kind !== "route-check") return;
        if (
          reply.id !== id ||
          !(reply.objection === null || typeof reply.objection === "string")
        )
          return lost();
        cleanup();
        if (reply.objection === null) resolve(reply.next);
        else reject(new Error(reply.objection));
      };
      if (signal?.aborted) return canceled();
      if (!channel.connected || !channel.send) return lost();
      channel.on("message", receive);
      channel.once("disconnect", lost);
      signal?.addEventListener("abort", canceled, { once: true });
      try {
        channel.send({ kind: "route-check", id, text }, (error) => {
          if (error) lost();
        });
      } catch {
        lost();
      }
    });
}
