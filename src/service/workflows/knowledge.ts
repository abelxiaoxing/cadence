/** Stage 6 shell-free knowledge maintenance, usage rotation, and knowledge-store invariant checks. */
import { join } from "node:path";
import { diagnosticText } from "../../verification-diagnostics.ts";
import { parseWireJson } from "../contracts/core.ts";
import {
  type WorkflowProposal,
  type WorkflowStep,
  workflowDocuments,
} from "../contracts/workflow.ts";
import {
  advanceKnowledgeUse,
  decodeKnowledgeUse,
  KNOWLEDGE_SCOPE,
  KNOWLEDGE_STORE,
  type KnowledgeLint,
  lintKnowledge,
} from "../knowledge-store.ts";
import { curationInstructions } from "../project-knowledge.ts";
import {
  type AssignmentContinuation,
  type AssignmentLifecycle,
  AttemptFailure,
  DirectCheckRepair,
} from "../workflow-controller.ts";
import { gitRun, WorkflowRefusal } from "../workflow-git.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import {
  IMPLEMENTATION_REPORT,
  type Live,
  PROMPT_BYTES,
  RECORD_BYTES,
} from "./types.ts";

interface KnowledgeAssignmentPort {
  runAssignment(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    stage: string,
    lifecycle: AssignmentLifecycle,
    kind?: "implementation" | "knowledge",
  ): Promise<void>;
  editAttempt(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    id: string,
    prompt: string,
    allowed: string[],
    kind?: WorkflowStep["kind"],
    restoreOnly?: ReadonlySet<string>,
    stepLabel?: string,
  ): Promise<WorkflowStep>;
}

export class WorkflowKnowledge {
  constructor(
    private readonly store: WorkflowStore,
    private readonly runner: WorkflowRunner,
  ) {}

  /** Deterministic knowledge-store invariant check for combined candidates
   * (after target absorption or multi-member batching). Parallel deliveries can
   * each pass Stage 6 learn() in isolation yet exceed the store budget or break
   * an anchor once combined. */
  assertKnowledge(
    cwd: string,
    changed: readonly string[],
    steps: readonly WorkflowStep[],
    allowDirectRepair: boolean,
  ): void {
    const blocking = lintKnowledge(cwd, changed).findings.filter(
      (f) => f.blocking,
    );
    if (!blocking.length) return;
    const summary = diagnosticText(
      blocking.map((f) => `${f.path}: ${f.detail}`).join("; "),
      2048,
      this.store.secrets(),
    );
    const message = `The knowledge store does not pass its checks on the combined candidate; correct it within the budget and fix dead anchors or routes: ${summary}`;
    const stepIds = steps.map((s) => s.id);
    if (allowDirectRepair && stepIds.length) {
      const direct = DirectCheckRepair.from(
        "knowledge store checks",
        message,
        stepIds,
        "knowledge:lint",
        KNOWLEDGE_SCOPE,
        this.store.secrets(),
      );
      if (direct) throw direct;
    }
    throw new AttemptFailure(message, stepIds, "knowledge:lint");
  }

  /** Whether this delivery can carry edits to the knowledge store: a commit
   * cannot deliver ignored paths. Skipped maintenance is said, never silent. */
  async storeDeliverable(live: Live, cwd = this.store.cwd): Promise<boolean> {
    if (!live.delivery) return true;
    const ignored = await gitRun(cwd, [
      "check-ignore",
      "--",
      KNOWLEDGE_STORE.index,
      `${KNOWLEDGE_STORE.topics}/topic.md`,
    ]);
    if (ignored.code === 1) return true;
    if (ignored.code !== 0)
      throw new WorkflowRefusal(
        "unavailable",
        `Could not determine knowledge store deliverability (git check-ignore: ${ignored.code ?? "no exit code"}).`,
      );
    live.notes.push(
      "Project knowledge was not maintained in this delivery: .cadence/ is ignored by Git here.",
    );
    return false;
  }

  /** What the run failed at and how it revised its route, oldest first. */
  private revisionHistory(live: Live): string {
    const lines: string[] = [];
    for (let n = 1; n <= (live.run.revision ?? 0); n++) {
      try {
        const file = this.store.files.read(
          this.store.path(live.run.id, `revisions/${n}.json`),
          RECORD_BYTES,
        );
        if (!file) continue;
        const record = parseWireJson(
          file.bytes.toString("utf8"),
          RECORD_BYTES,
        ) as {
          stage?: unknown;
          failure?: unknown;
          decision?: {
            level?: unknown;
            cause?: unknown;
            strategy?: unknown;
            route?: { drop?: unknown; add?: unknown } | null;
          };
        };
        const ids = (value: unknown, key?: string) =>
          Array.isArray(value)
            ? value
                .map((v) =>
                  String(key ? (v as Record<string, unknown>)?.[key] : v),
                )
                .join(", ")
            : "";
        const dropped = ids(record.decision?.route?.drop),
          given = ids(record.decision?.route?.add, "id");
        lines.push(
          `- Revision ${n} (${String(record.stage)}, ${String(record.decision?.level ?? "repair")}): ${String(record.failure).slice(0, 300)} Cause: ${String(record.decision?.cause).slice(0, 300)} Then: ${String(record.decision?.strategy).slice(0, 300)}${dropped ? ` Dropped assignments: ${dropped}.` : ""}${given ? ` Added or rewrote assignments: ${given}.` : ""}`,
        );
      } catch {
        /* An unreadable revision is simply not part of the brief. */
      }
    }
    return diagnosticText(lines.join("\n"), 6144, this.store.secrets());
  }

  /** Advances the store's usage record by this delivery and says what the
   * curator should look at because of it: the topic that has gone longest
   * without a look and the routes no worker has needed for a long time. The
   * record is advisory: when it cannot be read or kept its bytes are left as
   * they are and this delivery picks a topic without it. */
  /** Periodic maintenance rotation cadence (in deliveries) when a delivery has
   * no direct curation signals (no affected anchors, findings, revisions,
   * lessons, deviations, idle routes or named documents). */
  private static readonly ROTATION_CADENCE = 8;

  private knowledgeTurn(
    live: Live,
    lint: KnowledgeLint,
  ): { rotation: string | null; rotationDue: boolean; idle: string[] } {
    const topics = lint.usage.topics.map((t) => t.path);
    const path = join(this.store.root, "knowledge-use.json");
    try {
      const file = this.store.files.read(path, RECORD_BYTES);
      const next = advanceKnowledgeUse(
        file
          ? decodeKnowledgeUse(
              parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES),
            )
          : null,
        { routes: lint.routes, topics },
        live.routing.routed ?? [],
      );
      if (this.store.keep(path, next.use))
        return {
          rotation: next.rotation,
          rotationDue:
            next.rotation !== null &&
            next.use.deliveries % WorkflowKnowledge.ROTATION_CADENCE === 0,
          idle: next.idle,
        };
    } catch {
      /* Unreadable: handled below, bytes untouched. */
    }
    live.notes.push(
      "The knowledge store's usage record could not be read or kept; it was left as it is, and this delivery chose the topic to look over without it.",
    );
    return {
      rotation: topics.length
        ? topics[Number.parseInt(live.run.id.slice(0, 8), 16) % topics.length]
        : null,
      rotationDue: topics.length > 0,
      idle: [],
    };
  }

  /** Before final candidate verification, one assignment
   * maintains project knowledge: the managed store, inside its budget, and
   * any existing documents the agreement named. The store must pass its
   * deterministic checks before the combined candidate is verified again. */
  async learn(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    verifier: KnowledgeAssignmentPort,
  ): Promise<void> {
    live.knowledge.wrote = false;
    const documents = [
      ...new Set([
        ...workflowDocuments(p.plan),
        ...(live.routing.planned?.documents ?? []),
      ]),
    ];
    const managed =
      (p.plan.version === 3 ||
        p.plan.version === 4 ||
        p.plan.version === 5 ||
        p.plan.version === 6) &&
      (await this.storeDeliverable(live, cwd));
    if (!documents.length && !managed) return;
    live.knowledge.managed = managed;
    const paths = [...(managed ? KNOWLEDGE_SCOPE : []), ...documents];
    const initialLint = managed
      ? lintKnowledge(cwd, [...live.delivered])
      : undefined;
    // Counted once per delivery, however often the step below is repeated.
    const turn =
      managed && initialLint
        ? this.knowledgeTurn(live, initialLint)
        : { rotation: null, rotationDue: false, idle: [] };
    // Allow zero modifications without spawning an LLM curator when the store
    // already exists, passes lint cleanly, no anchored code changed, and this
    // delivery produced no lessons, revisions, deviations, idle routes, named
    // documents, or due periodic rotation.
    const needsCurator =
      documents.length > 0 ||
      !managed ||
      (initialLint !== undefined &&
        (initialLint.usage.indexBytes === 0 ||
          initialLint.revalidate.length > 0 ||
          initialLint.findings.length > 0)) ||
      (live.knowledge.lessons?.length ?? 0) > 0 ||
      (live.run.revision ?? 0) > 0 ||
      (live.run.deviations?.length ?? 0) > 0 ||
      turn.idle.length > 0 ||
      turn.rotationDue;
    if (!needsCurator) {
      live.notes.push(
        "Project knowledge: no affected anchors, store findings, revisions, worker lessons, or documents to update; left unchanged.",
      );
      live.knowledge.done = true;
      return;
    }
    let lastKnowledgeStep = "";
    const knowledgeBrief = (continuation?: AssignmentContinuation) => {
      const before = lintKnowledge(cwd, [...live.delivered]);
      const facts = live.verification.c0Checks?.steps.length
        ? live.verification.c0Checks.steps
        : (live.run.verification?.steps ?? [])
            .map((id) => this.store.findStep(live.run, id))
            .filter((s): s is WorkflowStep => !!s);
      const lead = curationInstructions({
        documents,
        managed,
        usage: before.usage,
        revalidate: before.revalidate,
        notes: before.findings.map((f) => `${f.path}: ${f.detail}`),
        rotation: turn.rotation,
        idle: turn.idle,
        lessons: diagnosticText(
          (live.knowledge.lessons ?? [])
            .map((lesson) => `- (${lesson.from}) ${lesson.text}`)
            .join("\n"),
          6144,
          this.store.secrets(),
        ),
        history: this.revisionHistory(live),
        deviations: this.store.deviationBrief(live, "work").trim(),
      });
      const continuationSuffix = continuation
        ? `\nContinue remaining knowledge curation from prior progress:\n${diagnosticText(continuation.summary, 4096, this.store.secrets())}`
        : "";
      const reserve =
        Buffer.byteLength(IMPLEMENTATION_REPORT) +
        Buffer.byteLength(this.store.deviationBrief(live, "work")) +
        256;
      if (!facts.length)
        return this.runner.boundedPrompt(
          lead,
          "",
          `\nFinal candidate checks${p.plan.version === 6 ? "" : " and independent review"} are pending. Base knowledge on the implemented files and their sources.${continuationSuffix}`,
          PROMPT_BYTES - reserve,
        );
      const heading = `\n${live.verification.c0Checks?.steps.length ? (continuation ? "Stage 5 behavior check evidence on exact C0:" : "Stage 5 behavior check evidence on exact C0 (make zero edits if nothing worth curating was learned):") : "Prior verification evidence (historical):"}\n`;
      const budget = this.runner.evidenceBudget(
        Buffer.byteLength(lead) +
          Buffer.byteLength(heading) +
          Buffer.byteLength(continuationSuffix),
        reserve,
        8192,
      );
      const ev =
        budget > 0 ? this.runner.evidence(live, facts, false, budget) : "";
      return this.runner.boundedPrompt(
        lead,
        ev ? `${heading}${ev}` : "",
        continuationSuffix,
        PROMPT_BYTES - reserve,
      );
    };
    await verifier.runAssignment(
      live,
      cwd,
      p,
      "project knowledge",
      {
        initial: async () => {
          live.run.phase = "learning";
          this.store.save(live);
          const step = await verifier.editAttempt(
            live,
            cwd,
            p,
            "project-knowledge",
            knowledgeBrief(),
            paths,
            "knowledge",
          );
          lastKnowledgeStep = step.id;
        },
        continueWork: async (handoff) => {
          live.run.phase = "learning";
          this.store.save(live);
          const step = await verifier.editAttempt(
            live,
            cwd,
            p,
            "project-knowledge",
            knowledgeBrief(handoff),
            paths,
            "knowledge",
            undefined,
            `project-knowledge-${handoff.revision}`,
          );
          lastKnowledgeStep = step.id;
        },
        postCheck: async () => {
          if (!managed) return;
          // What this delivery wrote must hold; the budget must hold regardless.
          const blocking = lintKnowledge(cwd, [
            ...live.delivered,
          ]).findings.filter((f) => f.blocking);
          if (blocking.length) {
            const detail = diagnosticText(
              blocking.map((f) => `${f.path}: ${f.detail}`).join("; "),
              2048,
              this.store.secrets(),
            );
            const latest =
              [...live.run.steps].reverse().find((s) => s.kind === "knowledge")
                ?.id ?? lastKnowledgeStep;
            const stepId =
              latest ||
              this.runner.failedStep(
                live,
                "knowledge-lint",
                "knowledge",
                detail,
              ).id;
            throw new AttemptFailure(
              `The knowledge store does not pass its checks; correct it within the budget: ${detail}`,
              [stepId],
              "knowledge:lint",
            );
          }
        },
        scope: () => paths,
      },
      "knowledge",
    );
    live.knowledge.done = true;
  }
}
