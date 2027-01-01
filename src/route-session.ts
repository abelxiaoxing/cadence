/** One readonly planning worker lifetime. Only failed submissions spend a correction;
 * source inspection and SDK model-request retries are not planning attempts. */
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import {
  type EpicLedger,
  type GoalContract,
  isEpicLedgerV2,
} from "./service/contracts/epic.ts";
import {
  fitJsonStringWithNotice,
  type WorkflowPlan,
} from "./service/contracts/workflow.ts";
import { diagnosticText } from "./verification-diagnostics.ts";

export const ROUTE_REFUSALS = { consecutive: 3, total: 8 } as const;
export const ROUTE_INPUT_BYTES = 65536;
const DEFAULT_ROUTE_PROMPT_BYTES = 32768;

export interface WaveRoutePromptInput {
  plan: WorkflowPlan;
  reserved: readonly string[];
  head?: string;
  branch?: string;
  contract?: GoalContract;
  epic?: EpicLedger;
  previousRefusal?: string;
  previousFiles?: readonly string[];
  /** UTF-8 byte budget for the complete prompt (defaults to 32768). */
  maxBytes?: number;
  /** Optional readable file path holding the complete authoritative spec when truncated. */
  fullSpecPath?: string;
}

/** Build a fresh clean-context wave route-planning prompt combining the Goal
 * Contract, structured Epic/Wave progress ledger (never prior verbose chat
 * transcripts), current repository HEAD state, and 3-stage DAG / writeScope /
 * Red-Green / protectedTestPaths instructions. */
export function buildWaveRoutePrompt(input: WaveRoutePromptInput): string {
  const { plan, reserved, head, branch, epic } = input;
  const contract =
    input.contract ??
    (epic && !isEpicLedgerV2(epic) ? epic.contract : undefined) ??
    plan.contract;
  const active = epic?.waves[epic.currentWave];
  const previous = epic?.waves[epic.currentWave - 1];
  const activeMilestones = active
    ? "milestoneIds" in active
      ? active.milestoneIds
      : [active.milestoneId]
    : undefined;
  const completedWaves = epic
    ? epic.waves
        .filter((w) => w.status === "merged" || w.status === "done")
        .map((w) => w.index)
    : [];
  const lines = [
    "Submit only this wave's DAG. Use one task when appropriate. Each task needs id (lowercase, digits and hyphens), title, instructions and writes. Include tests, fixtures and docs. Use after for dependencies.",
    "writes defines the allowed scope. Use checkout-relative files or directories, forward slashes, no trailing slash. Omit .cadence/ and reserved outputs. protectedTestPaths locks existing tests globally or per task (literal paths, max 64). Protect new tests only in downstream tasks.",
    "Stages: optional 0 serial prerequisites, 1 disjoint parallel worktrees (default), optional 2 serial integration. Reserve shared files in hotspots for stage 2 only.",
    'Default: {"tasks":[{"id":"sum","title":"Fix addition","instructions":"Correct the total and test negative inputs","writes":["src/sum.ts","test/sum.ts"]}]}. Project checks run automatically. Put behavioral requirements in instructions.',
    "Omit acceptance unless adding commands: greenCriteria.command is shell text; redBaseline requires direct command argv and outputAssertions.mustMatch regexes identifying a specific pre-edit failure (exit 1 by default). Never repeat project checks.",
  ];
  if (previous?.checkpointCommit)
    lines.push(
      "Previous wave paths are lookup hints only. Verify relevant interfaces at HEAD, not the old checkpoint.",
    );
  const maxBytes = input.maxBytes ?? DEFAULT_ROUTE_PROMPT_BYTES;
  // Put the current scope first. Repeating the entire Epic and the opening
  // spec on every wave can push the active milestone beyond the prompt cap.
  const buildPayload = (specValue: string | undefined) => ({
    ...(input.previousRefusal
      ? { previousRefusal: input.previousRefusal }
      : {}),
    ...(head ? { head } : {}),
    ...(branch ? { branch } : {}),
    progressLedger: epic && {
      epicId: epic.epicId,
      targetBranch: epic.targetBranch,
      currentWave: epic.currentWave,
      totalWaves: epic.waves.length,
      activeMilestones,
      previousWave:
        previous?.checkpointCommit &&
        (previous.status === "done" || previous.status === "merged")
          ? {
              index: previous.index,
              checkpoint: previous.checkpointCommit,
              changedFiles: input.previousFiles,
            }
          : undefined,
      completedWaveCount: completedWaves.length,
      completedWaves:
        completedWaves.length <= 16
          ? completedWaves
          : completedWaves.slice(-16),
    },
    goalContract: contract && {
      milestones: activeMilestones?.length
        ? contract.milestones.filter((m) => activeMilestones.includes(m.id))
        : contract.milestones,
      goal: contract.goal,
      contractDigest: contract.contractDigest,
      delivery: contract.delivery,
      installs: contract.installs,
      limits: contract.limits,
      nonGoals: contract.nonGoals,
      ...(specValue !== undefined ? { spec: specValue } : {}),
    },
    reserved,
    areas: plan.areas,
    documents: plan.documents,
    checks: plan.checks,
    testFile: plan.testFile,
    testFiles: plan.testFiles,
  });
  const prefixText = `${lines.join("\n")}\n`;
  const rawSpec = contract?.spec ?? "";
  let specValue: string | undefined = contract ? rawSpec : undefined;
  if (contract && rawSpec.trim()) {
    const fullPrompt = `${prefixText}${JSON.stringify(buildPayload(rawSpec))}`;
    if (Buffer.byteLength(fullPrompt, "utf8") > maxBytes) {
      const emptyPrompt = `${prefixText}${JSON.stringify(buildPayload(""))}`;
      const baseBytes = Buffer.byteLength(emptyPrompt, "utf8");
      // Account for the `""` already included in `emptyPrompt`.
      const specJsonBudget = Math.max(0, maxBytes - baseBytes + 2);
      const specBytes = Buffer.byteLength(rawSpec, "utf8");
      if (specJsonBudget >= 128) {
        const notice = input.fullSpecPath
          ? `\n\n[Specification truncated to fit route prompt budget (${specBytes} UTF-8 bytes total). Read the complete authoritative specification at: ${input.fullSpecPath}]`
          : `\n\n[Specification truncated to fit route prompt budget (${specBytes} UTF-8 bytes total)]`;
        specValue = fitJsonStringWithNotice(rawSpec, specJsonBudget, notice);
      } else {
        specValue = input.fullSpecPath
          ? `[Specification omitted to fit route prompt budget (${specBytes} UTF-8 bytes total). Read the complete authoritative specification at: ${input.fullSpecPath}]`
          : `[Specification omitted to fit route prompt budget (${specBytes} UTF-8 bytes total)]`;
      }
    }
  }
  return `${prefixText}${JSON.stringify(buildPayload(specValue))}`;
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
      // SDK diagnostics use tasks.0; owner diagnostics use tasks[0].
      this.last = diagnosticText(reason, 512, this.secrets).replace(
        /\btasks\.(\d+)(?=[.\s:]|$)/gu,
        "tasks[$1]",
      );
      const tasks = (this.args as { tasks?: { id?: unknown }[] } | null)?.tasks;
      // Use the first violated field/rule, not the rest of an SDK error list or
      // the current size of an over-budget value. A changed task is distinct.
      const issue =
        this.last.match(
          /^Validation failed for tool [^\n]+:\n\s*- ([^\n]+)/u,
        )?.[1] ?? this.last;
      const key = issue
        .replace(
          /\b(is|has) \d+ (bytes|entries); at most /gu,
          "exceeds $2 limit ",
        )
        .replace(/tasks\[(\d+)\](?=[.\s:]|$)/gu, (path, index) => {
          const id = Array.isArray(tasks) && tasks[Number(index)]?.id;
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
  generation?: never;
}
/** Nonterminal control reply, never a new assignment or a memory checkpoint. */
export interface GenerationAck {
  generation: "reserved" | "recorded" | "duplicate";
  ticket?: string;
  prompt: "";
}
export type OwnerFeedback = string | null | EngineerTurn | GenerationAck;
export type RouteCheck = (
  text: string,
  signal?: AbortSignal,
) => Promise<EngineerTurn | GenerationAck | undefined>;
export function routeCheckClient(
  channel: NodeJS.Process,
  unavailable: () => void,
): RouteCheck {
  let sequence = 0;
  return (text, signal) =>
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
          next?: EngineerTurn | GenerationAck;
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
