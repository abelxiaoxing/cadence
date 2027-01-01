/** Shared conversation control for browser and Pi CLI. The owner validates
 * execution agreements, enforces revision concurrency and run idempotency,
 * and owns workflow admission and delivery. */
import { randomUUID } from "node:crypto";
import { SHARED_CADENCE_INSTRUCTIONS } from "../cadence-instructions.ts";
import {
  buildCoordinatorContext,
  COORDINATOR_CONTEXT_BYTES,
  hasContinuableRun,
  inlineContinuation,
  observeCheckoutSummary,
} from "../coordinator-context.ts";
import {
  bindSubmittedDesignForDelivery,
  normalizeDeliverArguments,
} from "../coordinator-deliver-normalize.ts";
import {
  coordinatorArgumentKey,
  statusToolInput,
  stepToolInput,
} from "../coordinator-status.ts";
import {
  knowledgeToolInput,
  prepareAmendEpicArguments,
} from "../coordinator-tools.ts";
import type { InputImage } from "../image-content.ts";
import { diagnosticText } from "../verification-diagnostics.ts";
import { sanitizeData, sanitizeText } from "../worker-redaction.ts";
import { ContractError, canonicalJson, decodeId } from "./contracts/core.ts";
import {
  createDesignImageGrant,
  type DesignDraft,
  designMessage,
  newDesign,
  recommendsDesign,
  reviseDesign,
  submittedChoices,
} from "./contracts/design.ts";
import { EPIC_SCHEMA_V2, isEpicLedgerV2 } from "./contracts/epic.ts";
import type { ChoiceVersion } from "./contracts/models.ts";
import {
  type CadenceConversation,
  type ChatTurn,
  DESIGN_MESSAGE_BYTES,
  decodeCadenceConversation,
  type KnowledgeLookup,
  type WorkbenchCommand,
  type WorkbenchResult,
} from "./contracts/workbench.ts";
import {
  clipUnits,
  type ImageGrant,
  INVALID_IMAGE_DIRECTIVE,
  imageModelForSend,
  type ProposalInput,
  recordedInvestigations,
  researchInput,
  type WorkflowRun,
  workflowProposalInput,
} from "./contracts/workflow.ts";
import type { ConversationContexts } from "./conversation-contexts.ts";
import {
  CONTROL_BYTES as BYTES,
  ConversationControls,
  CONTROL_SCHEMA as SCHEMA,
  type Usable,
} from "./conversation-controls.ts";
import type { DeliveredMessage } from "./conversation-records.ts";
import type { ConversationControl, Conversations } from "./conversations.ts";
import type { ServiceCoordination } from "./coordination.ts";
import type { OwnerModelChoice } from "./model-choice.ts";
import type { ServiceOwner } from "./owner.ts";
import type { Caller } from "./ports.ts";
import {
  deriveDeliveryRunId,
  type FileSnapshot,
  hash,
} from "./private-files.ts";
import type { WorkbenchFiles } from "./workbench-files.ts";
import { UnacceptedConversationCommand } from "./workbench-send-refusal.ts";
import { projectChecks, projectConfig } from "./workflow-derived.ts";
import { WorkflowRefusal } from "./workflow-git.ts";
import { readEpicLedger } from "./workflows/epic-store.ts";
import type { AdmittedWorkflowEvent } from "./workflows/queries.ts";
import { UnacceptedWorkflowCommand } from "./workflows/types.ts";
import type { Workflows } from "./workflows.ts";

/** Recent control projection only. Every run link is retained separately. */
const RECENT_RUNS = 200;
/** Each research answer's initial preview; cadence_status reads the retained
 * result by its exact run/step identity, preserving original capture limits. */
const ANSWER_BYTES = 4096;
/** UTF-16 units per retained-result page. Even fully escaped twice for the
 * private IPC reply, a page fits well below its unchanged 384 KiB bound. */
const RESULT_UNITS = 8192;
/** What the coordinator did wrong is named by the service; the rest is for it
 * to keep. One delivery agreement, corrected, never a reduced variant of it. */
const CORRECT_DELIVERY =
  "Nothing was started. Correct that exact field and call cadence_deliver again in this turn without dropping user requirements, splitting or reducing the plan.";
const DELIVERY_REFUSALS: Partial<Record<string, string>> = {
  stale:
    "The project, model selection or owner changed before admission. Nothing was started; ask the user before trying again.",
  conflict:
    "Another active delivery or conflicting project state prevents starting this delivery. Nothing was started; explain this to the user.",
  forbidden:
    "The delivery contains a protected value or an unsafe path. Nothing was started. Do not retry blindly; explain this notice to the user.",
  capacity: "Workflow storage is unavailable. Nothing was started.",
  invalid:
    "The delivery cannot use this policy here (for example local-merge outside an existing Git branch). Nothing was started.",
  unavailable:
    "Git or the project state could not be observed. Nothing was started.",
};
const RESEARCH_REFUSALS: Partial<Record<string, string>> = {
  stale:
    "The project, model selection or owner changed. No investigation started.",
  capacity: "Workflow storage is unavailable. No investigation started.",
  forbidden:
    "The request contains a protected value. No investigation started.",
};

export { buildCoordinatorContext, COORDINATOR_CONTEXT_BYTES };

/** Pure static browser-coordinator policy; stays compact well under
 * LIMITS.instructionsBytes while per-turn working memory and the project
 * route table live in request.context via coordinator-context.ts. */
export const BROWSER_COORDINATOR_INSTRUCTIONS = `${SHARED_CADENCE_INSTRUCTIONS}\nBROWSER: Ask for a goal on prefix-only entry. Users stop work with Stop. A refused call did nothing. Correct invalid/invalid-plan as above; explain other refusals without retrying. After cadence_deliver starts a run, report the started status and end your turn immediately without polling cadence_status.`;
const DESIGN_DELIVER_INSTRUCTIONS = `${BROWSER_COORDINATOR_INSTRUCTIONS}\nThe user submitted their design choices. Proceed straight to cadence_deliver (do not wait for a second approval); the owner automatically binds the submitted design choices.`;
const DESIGN_DISCUSS_INSTRUCTIONS = `${BROWSER_COORDINATOR_INSTRUCTIONS}\nThe user submitted design choices for discussion (next: "discuss"). Continue discussing and refining based on their answers; do NOT call cadence_deliver in this turn.`;

const STEP_REFRESH_HEADER =
  "[Note: underlying step output changed since an earlier read in this turn.]\n";

function clipTranscript(text: string, max: number): string {
  return text.length > max ? `${clipUnits(text, max)}\n… (truncated)` : text;
}

function formatStepTranscript(turn: ChatTurn | null): string {
  if (!turn) return "No retained transcript for this step.";
  const lines = [`Transcript (${turn.status})`];
  const history = turn.transcript;
  if (history?.pages && (history.omitted ?? 0) < history.pages)
    lines.push(
      `Archived pages: ${(history.omitted ?? 0) + 1}–${history.pages}. Pass page with transcript: true to read one.`,
    );
  if (history?.omitted)
    lines.push(`Earlier pages 1–${history.omitted} omitted.`);
  if (turn.omitted.other) lines.push("Some activity was clipped or omitted.");
  for (const item of turn.items)
    lines.push(
      item.role === "tool"
        ? `tool ${item.name}${item.error ? " (error)" : ""} ${clipTranscript(item.args, 512)}\n→ ${clipTranscript(item.text, 4096)}`
        : `${item.role}: ${clipTranscript(item.text, 8192)}`,
    );
  if (turn.notice) lines.push(turn.notice);
  return clipTranscript(lines.join("\n\n"), 48 * 1024);
}

/** Internal/historical fields are not exposed to the coordinator. */
function visibleDesign({
  publication: _pub,
  pendingPublication: _pending,
  prepared: _prepared,
  agreement: _agreement,
  imageGrant: _imageGrant,
  ...draft
}: DesignDraft) {
  return draft;
}

type Send = Extract<WorkbenchCommand, { kind: "cadence-send" }>;
/** Explained, effect-free tool refusal the coordinator can relay. */
const refusal = (refused: string, notice: string) => ({ refused, notice });

export class ConversationWorkflow {
  readonly records: ConversationControls;
  /** conversationId -> active coordinator turn. */
  private readonly active = new Map<string, string>();
  constructor(
    private readonly o: {
      coordination: ServiceCoordination;
      owner: ServiceOwner;
      choice: OwnerModelChoice;
      contexts?: ConversationContexts;
      conversations: Conversations;
      workflows: Workflows;
      /** The project checkout, whose route table the coordinator is given. */
      cwd?: string;
      files: Pick<WorkbenchFiles, "read" | "dependencyEntry">;
      secrets(): readonly string[];
    },
  ) {
    this.records = new ConversationControls({
      directory: o.coordination.directory,
      files: o.coordination.files,
      conversations: o.conversations.records,
      assertCurrent: () => o.owner.lease.assert(),
    });
  }
  private save(state: CadenceConversation, file?: FileSnapshot) {
    this.o.owner.lease.assert();
    if (!Number.isSafeInteger(state.revision))
      throw new ContractError("capacity");
    const {
      notice: _projectionOnly,
      archivedProposal: _archivedOnly,
      ...persisted
    } = {
      ...state,
      runs: state.runs.slice(-RECENT_RUNS),
    };
    const body = canonicalJson(
      { schema: SCHEMA, state: decodeCadenceConversation(persisted) },
      BYTES,
    );
    try {
      if (file)
        this.o.coordination.files.replace(
          this.records.path(state.id),
          file,
          body,
          BYTES,
        );
      else
        this.o.coordination.files.create(
          this.records.path(state.id),
          body,
          BYTES,
        );
    } catch (e) {
      this.o.owner.quarantine();
      throw e;
    }
  }
  async knowledge(source: KnowledgeLookup) {
    if ("investigation" in source)
      return this.o.workflows.investigationSummary(source.investigation);
    throw new ContractError("invalid");
  }
  private run(id: string): WorkflowRun {
    const view = this.o.workflows.view(id);
    if (view.kind !== "workflow" || view.response.type !== "run")
      throw new ContractError("unavailable");
    return view.response.run;
  }
  /** Whether a workflow identity has any retained/live observation. */
  private exists(runId: string): boolean {
    try {
      this.o.workflows.view(runId);
      return true;
    } catch (error) {
      return !(error instanceof ContractError && error.code === "unavailable");
    }
  }
  /** Validate shared conversation control state before admitting a new native
   * (Pi CLI) delivery. Never called for idempotent receipt lookups. */
  assertNativeDelivery(
    conversationId: string,
    plan: ProposalInput,
    expectedRevision?: number,
    consumedDesign?: { id: string; revision: number },
    imageGrant?: ImageGrant,
  ): void {
    const { state, file } = this.records.usable(conversationId);
    const designGrant = imageGrant?.design;
    if (
      !file &&
      expectedRevision === undefined &&
      !consumedDesign &&
      !designGrant
    )
      return;
    if (!state.enabled || state.revision !== expectedRevision)
      throw new ContractError("stale");
    if (designGrant && !consumedDesign) throw new ContractError("forbidden");
    if (consumedDesign) {
      const d = state.design;
      if (
        !d ||
        !d.submitted ||
        d.next !== "deliver" ||
        d.id !== consumedDesign.id ||
        d.revision !== consumedDesign.revision ||
        !("goal" in plan)
      )
        throw new ContractError("stale");
      if (designGrant) {
        const storedGrant = d.imageGrant;
        if (
          !storedGrant ||
          designGrant.id !== d.id ||
          designGrant.revision !== d.revision ||
          storedGrant.sendId !== designGrant.originSendId ||
          storedGrant.digest !== designGrant.digest ||
          canonicalJson(storedGrant.imageModel) !==
            canonicalJson(imageGrant.imageModel)
        )
          throw new ContractError("forbidden");
      }
      // Verify the delivered agreement carries the exact submitted design
      // choices (either via contract.submittedDesign or legacy outcomes.choices).
      const expected = submittedChoices(d);
      const snapshot = plan.contract?.submittedDesign;
      const snapshotMatches =
        snapshot !== undefined &&
        snapshot.id === d.id &&
        snapshot.revision === d.revision &&
        Object.keys(snapshot.choices).length === expected.size &&
        [...expected.entries()].every(([k, v]) => snapshot.choices[k] === v);
      const expectedValues = new Set(expected.values());
      const actualValues = new Set(
        plan.outcomes?.flatMap((o) => o.choices ?? []),
      );
      const outcomesMatch =
        actualValues.size === expectedValues.size &&
        [...expectedValues].every((choice) => actualValues.has(choice));
      if (!snapshotMatches && !outcomesMatch) throw new ContractError("stale");
      return;
    }
    if (
      state.design &&
      (!state.design.submitted || state.design.next === "deliver")
    )
      throw new ContractError("stale");
  }
  /** Synchronously link a newly admitted workflow into its conversation state
   * before worker execution begins (for both WebUI and Pi CLI).
   * - research: appends runId only; NEVER clears state.design or activeDeliveryRunId.
   * - delivery: appends runId, binds `activeDeliveryRunId`, and clears design
   *   ONLY when consumedDesign matches the exact designId + revision. */
  linkAdmittedRun(event: AdmittedWorkflowEvent): void {
    const { conversationId, runId, kind, consumedDesign, dismissedDesign } =
      event;
    if (!conversationId) return;
    try {
      const current = this.records.usable(conversationId);
      const alreadyLinked = current.state.runs.includes(runId);
      const alreadyActiveLane =
        kind !== "delivery" || current.state.activeDeliveryRunId === runId;
      const shouldConsumeDesign =
        kind === "delivery" &&
        consumedDesign !== undefined &&
        current.state.design !== undefined &&
        current.state.design.id === consumedDesign.id &&
        current.state.design.revision === consumedDesign.revision;
      const shouldDismissDesign =
        kind === "delivery" &&
        dismissedDesign !== undefined &&
        current.state.design !== undefined &&
        current.state.design.submitted &&
        current.state.design.next === "discuss" &&
        current.state.design.id === dismissedDesign.id &&
        current.state.design.revision === dismissedDesign.revision;
      const shouldClearDesign = shouldConsumeDesign || shouldDismissDesign;
      if (alreadyLinked && alreadyActiveLane && !shouldClearDesign) return;
      const base = shouldClearDesign
        ? (() => {
            const { design: _consumed, ...rest } = current.state;
            return rest;
          })()
        : current.state;
      this.o.conversations.bindControl(conversationId);
      this.save(
        {
          ...base,
          ...(kind === "delivery" ? { activeDeliveryRunId: runId } : {}),
          revision: current.state.revision + 1,
          runs: alreadyLinked
            ? current.state.runs
            : [...current.state.runs, runId],
        },
        current.file,
      );
    } catch {
      /* Unusable conversation control never fails an admitted workflow. */
    }
  }
  /** Authoritative conversation main-line check (T22, T31). Fails closed if the
   * conversation's control record is corrupt or another delivery still owns it. */
  assertDeliveryLaneAvailable(
    conversationId: string,
    allowedRunId?: string,
  ): void {
    const { state } = this.records.usable(conversationId);
    const holder = state.activeDeliveryRunId;
    if (!holder || holder === allowedRunId) return;
    if (this.o.workflows.store.isDeliveryStillNonTerminal(holder)) {
      throw new WorkflowRefusal(
        "conflict",
        `Conversation already has an active or paused delivery (${holder}). Resume, amend, or abort it, or start a new conversation for an independent task.`,
      );
    }
  }
  /** Bind `activeDeliveryRunId` on this conversation (used by resume and
   * historical rollback before touching Git). */
  acquireDeliveryLane(conversationId: string, runId: string): void {
    try {
      const current = this.records.usable(conversationId);
      const alreadyLinked = current.state.runs.includes(runId);
      if (alreadyLinked && current.state.activeDeliveryRunId === runId) return;
      this.o.conversations.bindControl(conversationId);
      this.save(
        {
          ...current.state,
          activeDeliveryRunId: runId,
          revision: current.state.revision + 1,
          runs: alreadyLinked
            ? current.state.runs
            : [...current.state.runs, runId],
        },
        current.file,
      );
    } catch {
      /* Never crash a live workflow if conversation control became unavailable. */
    }
  }
  /** Exact-runId release of `activeDeliveryRunId` on terminal settlement only.
   * Never clears a newer run's ownership or fires on `paused`. */
  releaseDeliveryLane(conversationId: string | undefined, runId: string): void {
    if (!conversationId) return;
    try {
      const current = this.records.usable(conversationId);
      if (!current.file || current.state.activeDeliveryRunId !== runId) return;
      const { activeDeliveryRunId: _cleared, ...rest } = current.state;
      this.save(
        {
          ...rest,
          revision: current.state.revision + 1,
        },
        current.file,
      );
    } catch {
      /* Never fail terminal settlement on unusable conversation control. */
    }
  }
  /** Startup reconciliation for non-terminal deliveries discovered in
   * `workflows-v1` whose `activeDeliveryRunId` link was missed by an abrupt crash. */
  reconcileRecoveredLaneDeliveries(
    lanes: readonly { runId: string; conversationId: string }[],
  ): void {
    for (const { runId, conversationId } of lanes) {
      try {
        const current = this.records.usable(conversationId);
        if (!current.file) continue;
        const alreadyLinked = current.state.runs.includes(runId);
        if (alreadyLinked && current.state.activeDeliveryRunId === runId)
          continue;
        this.save(
          {
            ...current.state,
            activeDeliveryRunId: current.state.activeDeliveryRunId ?? runId,
            revision: current.state.revision + 1,
            runs: alreadyLinked
              ? current.state.runs
              : [...current.state.runs, runId],
          },
          current.file,
        );
      } catch {
        /* Unusable or unrelated conversation state is never repaired silently. */
      }
    }
  }
  /** Best-effort repair of conversation run indexes for runs that were settled
   * from interrupted live state during this startup (never re-inserts evicted
   * historical runs). */
  reconcileRecoveredRuns(
    recovered: readonly { runId: string; conversationId: string }[],
  ): void {
    for (const { runId, conversationId } of recovered) {
      try {
        const current = this.records.usable(conversationId);
        if (!current.file || current.state.runs.includes(runId)) continue;
        this.save(
          {
            ...current.state,
            revision: current.state.revision + 1,
            runs: [...current.state.runs, runId],
          },
          current.file,
        );
      } catch {
        /* Unusable or unrelated conversation state is never repaired silently. */
      }
    }
  }
  /** Best-effort link of an uncertain admission; never a retry. */
  private attach(
    conversationId: string,
    runId: string,
    consumedDesign?: { id: string; revision: number },
  ) {
    try {
      const current = this.records.usable(conversationId);
      if (current.state.runs.includes(runId)) return;
      const shouldConsume =
        consumedDesign &&
        current.state.design?.id === consumedDesign.id &&
        current.state.design.revision === consumedDesign.revision;
      const base = shouldConsume
        ? (() => {
            const { design: _retired, ...rest } = current.state;
            return rest;
          })()
        : current.state;
      this.save(
        {
          ...base,
          revision: current.state.revision + 1,
          runs: [...current.state.runs, runId],
        },
        current.file,
      );
    } catch {
      /* The owner retains the uncertainty; nothing is inferred here. */
    }
  }
  private preview(run: WorkflowRun, bytes: number, steps: number) {
    const clip = (value: string, maximum: number) =>
      diagnosticText(value, maximum, this.o.secrets());
    const continuation = inlineContinuation(run);
    const epicSummary = run.epic
      ? (() => {
          const focus = Math.min(
            run.epic.currentWave,
            Math.max(0, run.epic.milestones.length - 1),
          );
          const windowMilestones =
            run.epic.milestones.length <= 16
              ? run.epic.milestones
              : run.epic.milestones.slice(
                  Math.max(0, focus - 4),
                  Math.min(run.epic.milestones.length, focus + 12),
                );
          const windowWaves =
            run.epic.waves.length <= 16
              ? run.epic.waves
              : run.epic.waves.slice(
                  Math.max(0, focus - 2),
                  Math.min(run.epic.waves.length, focus + 6),
                );
          return {
            ...(run.epic.schema ? { schema: run.epic.schema } : {}),
            epicId: run.epic.epicId,
            status: run.epic.status,
            currentWave: Math.min(
              run.epic.currentWave + 1,
              Math.max(1, run.epic.totalWaves),
            ),
            totalWaves: Math.max(1, run.epic.totalWaves),
            ...(run.epic.contractRevision !== undefined
              ? { contractRevision: run.epic.contractRevision }
              : {}),
            ...(run.epic.controlRevision !== undefined
              ? { controlRevision: run.epic.controlRevision }
              : {}),
            contractDigest: run.epic.contractDigest,
            milestones: windowMilestones.map((m) => ({
              id: m.id,
              title: m.title,
              status: m.status,
            })),
            ...(run.epic.milestones.length > windowMilestones.length
              ? { milestonesTotal: run.epic.milestones.length }
              : {}),
            waves: windowWaves.map((w) => ({
              wave: w.index + 1,
              status: w.status,
              milestones: w.milestoneIds,
              tasks: w.tasks.map((t) => ({
                id: t.id,
                stage: t.stage,
                state: t.state,
              })),
            })),
            ...(run.epic.activeBreaker
              ? { activeBreaker: run.epic.activeBreaker }
              : {}),
            ...(run.epic.activePause
              ? { activePause: run.epic.activePause }
              : {}),
            ...(run.epic.pauseRequest
              ? { pauseRequest: run.epic.pauseRequest }
              : {}),
            ...(run.epic.breakpoints?.length
              ? { breakpoints: run.epic.breakpoints }
              : {}),
            ...(run.epic.pendingDraft
              ? { pendingDraft: run.epic.pendingDraft }
              : {}),
          };
        })()
      : undefined;
    const { epic: _rawEpic, ...runWithoutRawEpic } = run;
    return {
      ...runWithoutRawEpic,
      goal: clip(run.goal, 320),
      notice: clip(run.notice, 512),
      ...(continuation ? { continuation } : {}),
      ...(epicSummary ? { epicSummary } : {}),
      stepsOmitted: Math.max(0, run.steps.length - steps),
      steps: run.steps.slice(-steps).map((s) => {
        const text = clip(s.text, bytes);
        return {
          ...s,
          text,
          truncated: s.truncated || text !== s.text,
          result: { runId: run.id, stepId: s.id },
        };
      }),
    };
  }
  private answers(run: WorkflowRun, questions: number) {
    const clip = (value: string, maximum: number) =>
      diagnosticText(value, maximum, this.o.secrets());
    const latest = new Map<number, WorkflowRun["steps"][number]>();
    for (const s of run.steps) {
      const n = /^research-([0-9]+)-/u.exec(s.id);
      if (s.kind === "research" && n) latest.set(Number(n[1]), s);
    }
    const items = Array.from({ length: questions }, (_, i) => {
      const s = latest.get(i + 1);
      if (!s)
        return {
          question: i + 1,
          status: "not-asked",
          text: "The run did not get to ask this question.",
        };
      const text = clip(s.text, ANSWER_BYTES);
      const truncated = s.truncated || text !== s.text;
      return {
        question: i + 1,
        status: s.status,
        ...(s.investigation ? { investigation: s.investigation } : {}),
        text,
        truncated,
        result: { runId: run.id, stepId: s.id },
      };
    });
    const anyTruncated = items.some((q) => "truncated" in q && q.truncated);
    return {
      id: run.id,
      status: run.status,
      notice: clip(run.notice, 1024),
      ...(anyTruncated
        ? {
            hint: "Truncated answers retain full output on the owner; call cadence_step({ runId, stepId, page: 1 }) before asking another investigation.",
          }
        : {}),
      questions: items,
    };
  }
  private step(
    current: Usable,
    args: unknown,
    seenSteps: Map<
      string,
      { totalPages: number; pageHashes: Map<number, string> }
    >,
  ) {
    let parsed: ReturnType<typeof stepToolInput>;
    try {
      parsed = stepToolInput(args);
    } catch (error) {
      return refusal(
        "invalid",
        diagnosticText(
          error instanceof Error
            ? error.message
            : "cadence_step: invalid input",
          512,
          this.o.secrets(),
        ),
      );
    }
    const { runId, stepId, page, transcript } = parsed;
    if (!current.state.runs.includes(runId))
      return refusal(
        "invalid",
        "runId: use a run recorded in this conversation. No work started.",
      );
    if (transcript) {
      try {
        const res = this.o.workflows.transcript(runId, stepId, page);
        if (res.kind !== "workflow-transcript")
          throw new ContractError("unavailable");
        return {
          runId,
          stepId,
          transcript: true,
          ...(page !== undefined ? { page } : {}),
          text: formatStepTranscript(res.turn),
        };
      } catch {
        return refusal(
          "unavailable",
          "No retained transcript can be read for this step. This is not evidence of completion or permission to repeat work.",
        );
      }
    }
    const requestedPage = page ?? 1;
    try {
      const detail = this.o.workflows.detail(
        runId,
        stepId,
        requestedPage,
        RESULT_UNITS,
      );
      if (detail.kind !== "file") throw new ContractError("unavailable");
      let actualPage = detail.page ?? requestedPage;
      let totalPages = detail.totalPages ?? 1;
      let pageText = detail.text;
      let limited = detail.limited;
      // Fallback slicing when an isolated mock detail() returns unpaged text.
      if (detail.page === undefined || detail.totalPages === undefined) {
        const pages: string[] = [];
        let offset = 0;
        while (offset < detail.text.length) {
          const slice = clipUnits(detail.text.slice(offset), RESULT_UNITS);
          pages.push(slice);
          offset += slice.length;
        }
        totalPages = Math.max(1, pages.length);
        if (requestedPage > totalPages) {
          return refusal(
            "invalid",
            `page: step has ${totalPages} page(s); use 1..${totalPages}.`,
          );
        }
        actualPage = requestedPage;
        pageText = pages[actualPage - 1] ?? "";
        limited = detail.limited || actualPage < totalPages;
      }
      const key = `${runId}:${stepId}`;
      const pageHash = hash(pageText);
      const prev = seenSteps.get(key);
      let refreshed = false;
      if (prev) {
        if (
          prev.totalPages !== totalPages ||
          (prev.pageHashes.has(actualPage) &&
            prev.pageHashes.get(actualPage) !== pageHash)
        ) {
          refreshed = true;
          prev.totalPages = totalPages;
          prev.pageHashes.clear();
        }
        prev.pageHashes.set(actualPage, pageHash);
      } else {
        seenSteps.set(key, {
          totalPages,
          pageHashes: new Map([[actualPage, pageHash]]),
        });
      }
      return {
        runId,
        stepId,
        page: actualPage,
        totalPages,
        limited,
        ...(refreshed ? { refreshed: true } : {}),
        text: refreshed ? `${STEP_REFRESH_HEADER}${pageText}` : pageText,
        nextPage: actualPage < totalPages ? actualPage + 1 : null,
        ...(actualPage < totalPages
          ? {
              hint: `More retained output follows (page ${actualPage} of ${totalPages}); call cadence_step({ runId, stepId, page: ${actualPage + 1} }) to continue.`,
            }
          : {}),
      };
    } catch {
      if (requestedPage > 1) {
        try {
          const first = this.o.workflows.detail(runId, stepId, 1, RESULT_UNITS);
          if (first.kind === "file" && first.totalPages !== undefined) {
            return refusal(
              "invalid",
              `page: step has ${first.totalPages} page(s); use 1..${first.totalPages}.`,
            );
          }
        } catch {
          /* Fall through to unavailable refusal. */
        }
      }
      return refusal(
        "unavailable",
        "No retained result can be read for this step. This is not evidence of completion or permission to repeat work.",
      );
    }
  }
  /** Atomically exits Cadence mode when admitting an ordinary message turn. */
  exitAndSend(
    c: Extract<WorkbenchCommand, { kind: "send" }>,
    beforeAccept?: () => void,
    claimImages?: () => InputImage[],
  ): WorkbenchResult {
    const receipt = this.o.conversations.receipt(c);
    if (receipt) return receipt;
    const { state, file } = this.records.usable(c.conversationId);
    if (!state.enabled || c.exitRevision !== state.revision)
      throw new ContractError("stale");
    if (this.active.has(c.conversationId)) throw new ContractError("conflict");
    const next: CadenceConversation = {
      id: state.id,
      revision: state.revision + 1,
      enabled: false,
      head: c.commandId,
      runs: state.runs,
      ...(state.activeDeliveryRunId
        ? { activeDeliveryRunId: state.activeDeliveryRunId }
        : {}),
    };
    return this.o.conversations.send(
      c,
      undefined,
      beforeAccept,
      claimImages,
      () => {
        this.o.conversations.bindControl(c.conversationId);
        this.save(next, file);
      },
    );
  }
  send(
    c: Send,
    beforeAccept?: () => void,
    claimImages?: () => InputImage[],
  ): WorkbenchResult {
    const enabled = c.intent !== "exit";
    if (!enabled && c.images?.length) throw new ContractError("invalid");
    const secrets = enabled ? this.o.secrets() : [];
    const input = {
      kind: "send" as const,
      commandId: c.commandId,
      conversationId: c.conversationId,
      head: c.head,
      text: enabled ? sanitizeText(c.text, secrets) : "exit cadence",
      ...(c.images?.length ? { images: c.images } : {}),
      model: c.model,
    };
    const receipt = this.o.conversations.receipt(input, !enabled);
    if (receipt) return receipt;
    const { state, file } = this.records.usable(c.conversationId);
    if (
      c.revision !== state.revision ||
      (c.intent === "message" && !state.enabled)
    )
      throw new ContractError("stale");
    if (enabled && this.active.has(c.conversationId))
      throw new ContractError("conflict");
    const recommendation = c.intent === "message" && recommendsDesign(c.text);
    const control = this.turnControl(
      c,
      { state, file },
      secrets,
      recommendation,
      enabled ? state.design : undefined,
    );
    return this.o.conversations.send(input, control, beforeAccept, claimImages);
  }
  private designOnBranch(
    conversationId: string,
    head: string | null,
    design?: DesignDraft,
    currentUserEntry?: string,
  ): boolean {
    if (!design?.anchor) return true;
    if (design.anchor.session !== conversationId) return false;
    if (currentUserEntry && design.anchor.entry === currentUserEntry)
      return true;
    if (!head) return false;
    if (head === design.anchor.entry) return true;
    return (
      this.o.conversations.records.branchContains?.(
        conversationId,
        head,
        design.anchor.entry,
      ) ?? false
    );
  }
  private turnControl(
    c: Send,
    { state, file }: Usable,
    secrets: readonly string[],
    recommendation: boolean,
    storedDesign?: DesignDraft,
  ): ConversationControl {
    const enabled = c.intent !== "exit";
    const onBranch = this.designOnBranch(
      c.conversationId,
      c.head,
      storedDesign,
    );
    let design = onBranch ? storedDesign : undefined;
    const submitting =
      c.intent === "design" ||
      (!!design && !design.submitted && recommendation);
    if (submitting) {
      if (!design || !state.enabled) throw new ContractError("stale");
      const submitted = reviseDesign(design, design.answers, true);
      if (
        c.intent === "design" &&
        (design.submitted ||
          submitted.answers.length !== design.answers.length ||
          c.text !== designMessage(submitted, DESIGN_MESSAGE_BYTES))
      )
        throw new ContractError("stale");
      design = { ...submitted, next: submitted.next ?? "deliver" };
    } else if (
      c.intent === "message" &&
      design?.submitted &&
      design.next === "discuss"
    ) {
      design = undefined;
    } else if (design?.imageGrant) {
      // Any non-submitting turn immediately expires a previous draft's image
      // authorization so it can never leak into a later unrelated delivery.
      const { imageGrant: _expired, ...withoutGrant } = design;
      design = withoutGrant;
    }
    const discussOnlySubmission = submitting && design?.next === "discuss";
    // Preserve the actual Send, not a redacted prompt or generated design summary.
    const sentImageModel =
      c.intent === "message" || c.intent === "enter"
        ? imageModelForSend(c.text)
        : undefined;
    const persistedDesign = onBranch ? design : storedDesign;
    const next: CadenceConversation = {
      id: state.id,
      revision: state.revision + 1,
      enabled,
      head: c.commandId,
      ...(enabled && persistedDesign ? { design: persistedDesign } : {}),
      runs: state.runs,
      ...(state.activeDeliveryRunId
        ? { activeDeliveryRunId: state.activeDeliveryRunId }
        : {}),
    };
    let message:
      | (DeliveredMessage & {
          batches: Map<string, string[]>;
          deliveryClaimed?: boolean;
          amendmentClaimed?: boolean;
          rejectedDeliver?: string;
          rejectedDesign?: string;
          rejectedAmend?: string;
        })
      | undefined;
    const scope = (origin: DeliveredMessage | undefined) => {
      if (!origin) return undefined;
      if (
        message?.commandId !== origin.commandId ||
        message.user !== origin.user ||
        message.source !== origin.source
      )
        message = { ...origin, batches: new Map() };
      return message;
    };
    const originals = new Set<Promise<unknown>>();
    const projectRoot = this.o.cwd;
    const seenSteps = new Map<
      string,
      { totalPages: number; pageHashes: Map<number, string> }
    >();
    const instructions = submitting
      ? discussOnlySubmission
        ? DESIGN_DISCUSS_INSTRUCTIONS
        : DESIGN_DELIVER_INSTRUCTIONS
      : BROWSER_COORDINATOR_INSTRUCTIONS;
    const control: ConversationControl = {
      instructions,
      ...(enabled
        ? {
            context: (execution) => {
              const recentIds = [...state.runs.slice(-4)];
              if (
                state.activeDeliveryRunId &&
                !recentIds.includes(state.activeDeliveryRunId)
              ) {
                recentIds.push(state.activeDeliveryRunId);
              }
              const recent = recentIds.map((id) => {
                try {
                  return this.run(id);
                } catch {
                  return { id };
                }
              });
              return buildCoordinatorContext({
                execution,
                runs: state.runs,
                recent,
                ...(state.activeDeliveryRunId
                  ? { activeDeliveryRunId: state.activeDeliveryRunId }
                  : {}),
                continuable: hasContinuableRun(recent),
                proposal: state.archivedProposal ?? null,
                design,
                projectRoot,
                secrets,
              });
            },
          }
        : {
            reply: "",
          }),
      accept: () => {
        this.o.conversations.bindControl(c.conversationId);
        this.save(next, file);
        if (enabled) this.active.set(c.conversationId, c.commandId);
      },
      onTool: (name, args, signal, delivered) => {
        const original = (async () => {
          if (
            signal.aborted ||
            this.active.get(c.conversationId) !== c.commandId
          )
            throw new ContractError("stale");
          const current = this.records.usable(c.conversationId);
          if (!current.state.enabled || current.state.head !== c.commandId)
            throw new ContractError("stale");
          const branchDesign = (user?: string) =>
            this.designOnBranch(
              c.conversationId,
              user ?? c.head,
              current.state.design,
              user,
            )
              ? current.state.design
              : undefined;
          if (name === "cadence_status") {
            let effectiveArgs: { runId?: string };
            try {
              effectiveArgs = statusToolInput(args);
            } catch (error) {
              return refusal(
                "invalid",
                diagnosticText(
                  error instanceof Error
                    ? error.message
                    : "cadence_status: invalid input",
                  512,
                  this.o.secrets(),
                ),
              );
            }
            const draft = branchDesign(delivered()?.user);
            if (effectiveArgs.runId) {
              const id = decodeId(effectiveArgs.runId);
              if (!current.state.runs.includes(id))
                return refusal(
                  "invalid",
                  "runId: use a run recorded in this conversation",
                );
              try {
                return {
                  ...(draft ? { design: visibleDesign(draft) } : {}),
                  run: this.preview(this.run(id), 512, 16),
                };
              } catch {
                return refusal(
                  "unavailable",
                  "No confirmed observation for this run. Do not infer completion or retry.",
                );
              }
            }
            return {
              ...(draft ? { design: visibleDesign(draft) } : {}),
              runs: current.state.runs.slice(-4).map((id) => {
                try {
                  return this.preview(this.run(id), 256, 8);
                } catch {
                  return {
                    id,
                    observation: "unavailable",
                    notice:
                      "No confirmed run observation. Do not infer completion or retry.",
                  };
                }
              }),
            };
          }
          if (name === "cadence_step") {
            return this.step(current, args, seenSteps);
          }
          if (name === "cadence_knowledge") {
            let source: { investigation: string };
            try {
              source = knowledgeToolInput(args);
            } catch (error) {
              return refusal(
                "invalid",
                diagnosticText(
                  error instanceof Error
                    ? error.message
                    : "Expected an investigation lookup.",
                  512,
                  this.o.secrets(),
                ),
              );
            }
            try {
              return await this.knowledge(source);
            } catch (error) {
              if (this.o.owner.state !== "idle") throw error;
              const code =
                error instanceof ContractError ? error.code : "unavailable";
              return refusal(
                code,
                "investigation: the owner could not read that recorded investigation.",
              );
            }
          }
          const delivery = delivered();
          const origin = scope(delivery);
          const investigations = origin
            ? [...origin.batches.values()].flat()
            : [];
          if (name === "cadence_design") {
            let published: DesignDraft;
            try {
              published = newDesign(
                randomUUID(),
                args,
                branchDesign(origin?.user),
                Date.now(),
                investigations,
              );
            } catch (error) {
              const notice = diagnosticText(
                error instanceof Error
                  ? error.message
                  : "questions: invalid design",
                512,
                this.o.secrets(),
              );
              const key = coordinatorArgumentKey(args);
              const repeated = key && origin?.rejectedDesign === key;
              if (origin) origin.rejectedDesign = key;
              return refusal(
                "invalid",
                repeated ? `Unchanged invalid design. ${notice}` : notice,
              );
            }
            if (origin) origin.rejectedDesign = undefined;
            const currentImageModel = origin
              ? origin.commandId === c.commandId
                ? sentImageModel
                : origin.inputImageModel
              : undefined;
            if (published.next !== "discuss" && currentImageModel === null)
              return refusal(
                "invalid-image-directive",
                INVALID_IMAGE_DIRECTIVE,
              );
            if (origin)
              published = {
                ...published,
                anchor: { session: c.conversationId, entry: origin.user },
                ...(published.next !== "discuss" && currentImageModel
                  ? {
                      imageGrant: createDesignImageGrant(
                        published.id,
                        origin.commandId,
                        currentImageModel,
                      ),
                    }
                  : {}),
              };
            const encoded = canonicalJson(published);
            if (sanitizeData(published, this.o.secrets()) !== encoded)
              return refusal("forbidden", "Design contains protected text.");
            this.save(
              {
                ...current.state,
                design: published,
                revision: current.state.revision + 1,
              },
              current.file,
            );
            return {
              designId: published.id,
              next: published.next ?? "deliver",
              notice:
                published.next === "discuss"
                  ? "Design choices published for discussion. Finish this turn and wait for the user's selections."
                  : "Design choices published. Finish this turn and wait for the user's selections; implementation will start directly once submitted.",
            };
          }
          const epoch = this.o.owner.lease.registration.epoch;
          const model =
            c.model.conversation && this.o.contexts
              ? this.o.contexts.snapshot(c.model.conversation).version
              : this.o.choice.snapshot().version;
          if (
            model.epoch !== c.model.epoch ||
            model.configRev !== c.model.configRev ||
            model.catalogId !== c.model.catalogId
          )
            return refusal(
              "stale",
              "The model selection changed after this message was sent. Nothing was started; ask the user to send again.",
            );
          if (name === "cadence_amend_epic") {
            if (!origin)
              return refusal(
                "unavailable",
                "Could not confirm the delivered user message for this turn. Nothing was staged.",
              );
            if (discussOnlySubmission && origin.commandId === c.commandId)
              return refusal(
                "discuss-only",
                'This design batch was submitted for discussion (next: "discuss"). Continue discussing without staging a plan amendment.',
              );
            if (origin.deliveryClaimed)
              return refusal(
                "conflict",
                "A delivery was already started or attempted for this message; cannot also stage an amendment in the same turn.",
              );
            let prepared: ReturnType<typeof prepareAmendEpicArguments>;
            try {
              prepared = prepareAmendEpicArguments(args);
            } catch (error) {
              const notice = diagnosticText(
                error instanceof Error
                  ? error.message
                  : "cadence_amend_epic: invalid arguments",
                512,
                this.o.secrets(),
              );
              const key = coordinatorArgumentKey(args);
              const repeated = key && origin.rejectedAmend === key;
              origin.rejectedAmend = key;
              return refusal(
                "invalid",
                repeated
                  ? `Unchanged invalid cadence_amend_epic arguments. ${notice}`
                  : notice,
              );
            }
            const targetRunId = this.resolvePausedEpicRunId(
              current.state,
              prepared.runId,
            );
            if (!targetRunId.ok) {
              return refusal(targetRunId.code, targetRunId.notice);
            }
            const ledger = readEpicLedger(
              this.o.workflows.store,
              targetRunId.runId,
            );
            if (!ledger) {
              return refusal(
                "invalid",
                `runId: ${targetRunId.runId} is not a rolling-wave Epic run.`,
              );
            }
            if (!isEpicLedgerV2(ledger)) {
              return refusal(
                "invalid",
                `runId: ${targetRunId.runId} uses legacy schema ${ledger.schema} (read-only); cadence_amend_epic requires ${EPIC_SCHEMA_V2}.`,
              );
            }
            if (ledger.status !== "paused") {
              return refusal(
                "conflict",
                `Run ${targetRunId.runId} must be paused before staging an amendment (current status: ${ledger.status}).`,
              );
            }
            try {
              this.o.workflows.command(randomUUID(), epoch, {
                action: "amend-draft",
                runId: targetRunId.runId,
                baseRevision: ledger.contractRevision,
                baseContractDigest: ledger.contractDigest,
                summary: prepared.summary,
                ...(prepared.operations
                  ? { operations: prepared.operations }
                  : {}),
                ...(prepared.goal !== undefined ? { goal: prepared.goal } : {}),
                ...(prepared.globalSpec !== undefined
                  ? { globalSpec: prepared.globalSpec }
                  : {}),
                ...(prepared.nonGoals !== undefined
                  ? { nonGoals: prepared.nonGoals }
                  : {}),
                ...(prepared.checks !== undefined
                  ? { checks: prepared.checks }
                  : {}),
                ...(prepared.installs !== undefined
                  ? { installs: prepared.installs }
                  : {}),
                ...(prepared.limits !== undefined
                  ? { limits: prepared.limits }
                  : {}),
                conversationId: c.conversationId,
              });
            } catch (error) {
              const code =
                error instanceof WorkflowRefusal
                  ? error.code
                  : error instanceof ContractError
                    ? error.code
                    : "invalid";
              const detail =
                error instanceof WorkflowRefusal
                  ? error.detail
                  : error instanceof Error
                    ? error.message
                    : "Amendment draft rejected";
              const key = coordinatorArgumentKey(args);
              const repeated = key && origin.rejectedAmend === key;
              origin.rejectedAmend = key;
              return refusal(
                code,
                repeated
                  ? `Unchanged invalid cadence_amend_epic arguments. ${diagnosticText(detail, 512, this.o.secrets())}`
                  : diagnosticText(detail, 512, this.o.secrets()),
              );
            }
            origin.rejectedAmend = undefined;
            origin.amendmentClaimed = true;
            const staged = this.o.workflows.amendment(targetRunId.runId);
            const amendView =
              staged.kind === "workflow-amendment"
                ? staged.amendment
                : undefined;
            return {
              runId: targetRunId.runId,
              draftDigest: amendView?.pending?.draftDigest ?? null,
              baseRevision: ledger.contractRevision,
              targetRevision: ledger.contractRevision + 1,
              summary: prepared.summary,
              diff: amendView?.diff ?? null,
              notice:
                "Amendment draft staged for single-click user confirmation on the AmendmentCard. Summarize the owner-computed diff, permission/command impacts, and any wave seal invalidation clearly, then end this turn without applying or starting work.",
            };
          }
          if (name === "cadence_deliver") {
            if (!origin)
              return refusal(
                "unavailable",
                "Could not confirm the delivered user message for this turn. Nothing was started.",
              );
            if (discussOnlySubmission && origin.commandId === c.commandId)
              return refusal(
                "discuss-only",
                'This design batch was submitted for discussion (next: "discuss"). Continue discussing without starting implementation.',
              );
            if (origin.amendmentClaimed)
              return refusal(
                "conflict",
                "An amendment draft was already staged in this turn. Wait for the user to confirm or dismiss it instead of starting a new delivery.",
              );
            if (origin.deliveryClaimed)
              return refusal(
                "conflict",
                "A delivery was already started or attempted for this message. Use cadence_status to observe it.",
              );
            const directImageModel =
              origin.commandId === c.commandId
                ? sentImageModel
                : origin.inputImageModel;
            if (directImageModel === null)
              return refusal(
                "invalid-image-directive",
                INVALID_IMAGE_DIRECTIVE,
              );
            const activeDraft = branchDesign(origin.user);
            let effectiveGrant: ImageGrant | undefined;
            if (directImageModel) {
              effectiveGrant = {
                sendId: origin.commandId,
                imageModel: directImageModel,
              };
            } else if (
              submitting &&
              origin.commandId === c.commandId &&
              activeDraft?.submitted &&
              activeDraft.next === "deliver" &&
              activeDraft.id === design?.id &&
              activeDraft.revision === design?.revision &&
              activeDraft.imageGrant
            ) {
              effectiveGrant = {
                sendId: origin.commandId,
                imageModel: activeDraft.imageGrant.imageModel,
                design: {
                  id: activeDraft.id,
                  revision: activeDraft.revision,
                  originSendId: activeDraft.imageGrant.sendId,
                  digest: activeDraft.imageGrant.digest,
                },
              };
            }
            // Claim synchronously before validation/owner admission so parallel
            // tool calls in the same message cannot double-start deliveries.
            origin.deliveryClaimed = true;
            const outcome = this.deliver(
              current,
              args,
              epoch,
              model,
              origin.commandId,
              investigations,
              activeDraft,
              effectiveGrant,
            );
            if ("releaseClaim" in outcome && outcome.releaseClaim)
              origin.deliveryClaimed = false;
            const response = outcome.reply;
            if (
              "refused" in response &&
              (response.refused === "invalid-plan" ||
                response.refused === "invalid")
            ) {
              const key = coordinatorArgumentKey(args);
              const repeated = key && origin.rejectedDeliver === key;
              origin.rejectedDeliver = key;
              if (repeated)
                return refusal(
                  response.refused,
                  `Unchanged invalid cadence_deliver arguments. ${response.notice}`,
                );
            } else origin.rejectedDeliver = undefined;
            return response;
          }
          if (name !== "cadence_research") throw new ContractError("invalid");
          return this.research(
            current,
            args,
            epoch,
            model,
            origin?.batches,
            signal,
            () => {
              scope(delivered());
              return message === origin;
            },
          );
        })();
        const tracked = original.finally(() => originals.delete(tracked));
        originals.add(tracked);
        return tracked;
      },
      settle: async () => {
        try {
          await Promise.allSettled(originals);
        } finally {
          if (this.active.get(c.conversationId) === c.commandId)
            this.active.delete(c.conversationId);
        }
      },
    };
    return control;
  }
  private resolvePausedEpicRunId(
    state: CadenceConversation,
    explicitRunId?: string,
  ): { ok: true; runId: string } | { ok: false; code: string; notice: string } {
    if (explicitRunId) {
      if (
        !state.runs.includes(explicitRunId) &&
        state.activeDeliveryRunId !== explicitRunId
      ) {
        return {
          ok: false,
          code: "invalid",
          notice: "runId: must reference a workflow run in this conversation.",
        };
      }
      return { ok: true, runId: explicitRunId };
    }
    if (state.activeDeliveryRunId) {
      return { ok: true, runId: state.activeDeliveryRunId };
    }
    for (const id of [...state.runs].reverse()) {
      try {
        const r = this.run(id);
        if (r.status === "paused" && r.epic) {
          return { ok: true, runId: id };
        }
      } catch {
        /* Skip unavailable runs. */
      }
    }
    return {
      ok: false,
      code: "conflict",
      notice:
        "No paused Epic run was found in this conversation. Pause a running cadence-epic/2 workflow before drafting an amendment.",
    };
  }

  private deliver(
    current: Usable,
    args: unknown,
    epoch: string,
    model: ChoiceVersion,
    sendId: string,
    investigations: string[],
    draft: DesignDraft | undefined,
    imageGrant?: ImageGrant,
  ): { reply: Record<string, unknown>; releaseClaim?: boolean } {
    if (draft && !draft.submitted)
      return {
        releaseClaim: true,
        reply: refusal(
          "design-pending",
          "The user is still editing the displayed questions. Finish this turn and wait for submission.",
        ),
      };
    const matchedDesign =
      draft?.submitted && draft.next === "deliver" ? draft : undefined;
    const inherited = matchedDesign?.investigations;
    let input: ProposalInput;
    try {
      const normalized = normalizeDeliverArguments(args);
      const boundDesign = matchedDesign
        ? bindSubmittedDesignForDelivery(normalized, matchedDesign)
        : undefined;
      const checkout = this.o.cwd
        ? observeCheckoutSummary(this.o.cwd)
        : undefined;
      const targetBranch =
        checkout?.branchRef &&
        sanitizeText(checkout.branchRef, this.o.secrets()) ===
          checkout.branchRef
          ? checkout.branchRef
          : undefined;
      input = workflowProposalInput(
        boundDesign ? boundDesign.args : normalized,
        {
          projectChecks: (extra) =>
            this.o.cwd
              ? projectChecks(projectConfig(this.o.cwd), extra)
              : extra,
          current: investigations,
          design: inherited,
          ...(boundDesign
            ? {
                answers: boundDesign.answers,
                submittedDesign: boundDesign.submittedDesign,
              }
            : {}),
          ...(targetBranch ? { targetBranch } : {}),
        },
      );
    } catch (error) {
      if (error instanceof ContractError && error.code !== "invalid")
        throw error;
      const detail =
        error instanceof WorkflowRefusal
          ? error.detail
          : error instanceof Error && !(error instanceof ContractError)
            ? error.message
            : "plan: is not valid";
      return {
        releaseClaim: true,
        reply: refusal(
          "invalid-plan",
          `${diagnosticText(detail, 512, this.o.secrets())}. ${CORRECT_DELIVERY}`,
        ),
      };
    }
    for (const [i, id] of ("goal" in input
      ? (input.investigations ?? [])
      : []
    ).entries())
      if (!this.o.workflows.investigated(id))
        return {
          releaseClaim: true,
          reply: refusal(
            "invalid-plan",
            `investigations[${i}]: no answer is recorded under "${id}". ${CORRECT_DELIVERY}`,
          ),
        };
    const runId = deriveDeliveryRunId(sendId);
    const consumedDesign = matchedDesign
      ? { id: matchedDesign.id, revision: matchedDesign.revision }
      : undefined;
    let admitted: WorkbenchResult;
    try {
      admitted = this.o.workflows.command(
        runId,
        epoch,
        {
          action: "deliver",
          plan: input,
          model,
          ...(imageGrant ? { imageGrant } : {}),
        },
        { definite: true, consumedDesign },
      );
    } catch (error) {
      if (error instanceof UnacceptedWorkflowCommand) {
        const code = error.code === "invalid" ? "invalid-plan" : error.code;
        return {
          releaseClaim: true,
          reply: refusal(
            code,
            error.detail
              ? `${diagnosticText(error.detail.replace(/[.\s]+$/u, ""), 512, this.o.secrets())}. ${code === "invalid-plan" ? CORRECT_DELIVERY : "Nothing was started."}`
              : (DELIVERY_REFUSALS[error.code] ??
                  `The delivery was refused (${error.code}). Nothing was started.`),
          ),
        };
      }
      if (this.o.owner.state === "idle" && !this.exists(runId)) {
        const code = error instanceof ContractError ? error.code : "invalid";
        const said =
          error instanceof WorkflowRefusal ? error.detail : undefined;
        return {
          releaseClaim: true,
          reply: refusal(
            code === "invalid" ? "invalid-plan" : code,
            said
              ? `${diagnosticText(said.replace(/[.\s]+$/u, ""), 512, this.o.secrets())}. ${code === "invalid" ? CORRECT_DELIVERY : "Nothing was started."}`
              : (DELIVERY_REFUSALS[code] ??
                  `The delivery was refused (${code}). Nothing was started.`),
          ),
        };
      }
      // Admission is uncertain: keep its identity observable; never retry.
      this.attach(current.state.id, runId, consumedDesign);
      throw error;
    }
    if (admitted.kind !== "workflow" || admitted.response.type !== "run")
      throw new ContractError("unavailable");
    const run = admitted.response.run;
    // Linked synchronously by onAdmitted before begin(); ensure linked here if
    // Workflows ran without a callback (e.g. isolated unit tests).
    const afterAdmit = this.records.usable(current.state.id);
    if (!afterAdmit.state.runs.includes(run.id)) {
      const shouldConsume =
        consumedDesign &&
        afterAdmit.state.design?.id === consumedDesign.id &&
        afterAdmit.state.design.revision === consumedDesign.revision;
      const base = shouldConsume
        ? (() => {
            const { design: _retired, ...rest } = afterAdmit.state;
            return rest;
          })()
        : afterAdmit.state;
      this.save(
        {
          ...base,
          revision: afterAdmit.state.revision + 1,
          runs: [...afterAdmit.state.runs, run.id],
        },
        afterAdmit.file,
      );
    }
    let proposalMeta:
      | { checks: string[]; build: string[]; links?: unknown }
      | undefined;
    try {
      const stored = this.o.workflows.proposal(run.id);
      proposalMeta = {
        checks: stored.plan.checks.map((c) => c.name),
        build: (stored.plan.build ?? []).map((b) => b.name),
        ...(stored.plan.links?.length ? { links: stored.plan.links } : {}),
      };
    } catch {
      /* Proposal details are optional display conveniences. */
    }
    return {
      reply: {
        runId: run.id,
        status: run.status,
        goal: run.goal,
        ...(proposalMeta ?? {}),
        notice:
          "Delivery accepted and queued/running in the background under the persistent owner. Report the started status to the user and end this turn immediately — do NOT poll cadence_status or wait for completion. Closing or switching the conversation does not cancel this work.",
      },
    };
  }
  private async research(
    current: Usable,
    args: unknown,
    epoch: string,
    model: ChoiceVersion,
    batches: Map<string, string[]> | undefined,
    signal: AbortSignal,
    stillDelivered: () => boolean,
  ) {
    let goal: string, questions: string[], roots: string[] | undefined;
    try {
      ({ goal, questions, roots } = researchInput(args));
    } catch (error) {
      return refusal(
        "invalid",
        `${diagnosticText(error instanceof Error && !(error instanceof ContractError) ? error.message : "request: is not valid", 512, this.o.secrets())}. No investigation was started. Correct exactly that and call again in this turn.`,
      );
    }
    const busy = this.o.workflows
      .activeRuns()
      .runs.filter(
        (r) => r.phase !== "research" && current.state.runs.includes(r.id),
      )
      .map((r) => r.id);
    if (busy.length)
      return refusal(
        "checkout-busy",
        `This conversation has an active delivery (${busy.join(", ")}). Wait for it to settle or open another conversation for a separate task; meanwhile use cadence_status. Nothing was started.`,
      );
    const id = randomUUID(),
      conversationId = current.state.id;
    try {
      this.o.workflows.command(id, epoch, {
        action: "research",
        goal,
        questions,
        ...(roots ? { roots } : {}),
        model,
      });
    } catch (error) {
      if (this.o.owner.state === "idle" && !this.exists(id)) {
        const code = error instanceof ContractError ? error.code : "invalid";
        return refusal(
          code,
          RESEARCH_REFUSALS[code] ?? "The investigation was refused.",
        );
      }
      // Admission is uncertain: keep its identity observable; never retry.
      this.attach(conversationId, id);
      throw error;
    }
    // Linked synchronously by onAdmitted before begin(); ensure linked here if
    // Workflows ran without a callback (e.g. isolated unit tests).
    // NEVER clear state.design on research!
    const afterAdmit = this.records.usable(conversationId);
    if (!afterAdmit.state.runs.includes(id)) {
      this.save(
        {
          ...afterAdmit.state,
          revision: afterAdmit.state.revision + 1,
          runs: [...afterAdmit.state.runs, id],
        },
        afterAdmit.file,
      );
    }
    batches?.set(id, []);
    await this.o.workflows.join(id);
    const run = this.run(id);
    if (
      run.id === id &&
      batches &&
      !signal.aborted &&
      stillDelivered() &&
      this.active.get(conversationId) === current.state.head &&
      this.records.usable(conversationId).state.head === current.state.head
    )
      batches.set(id, recordedInvestigations([run]));
    return this.answers(run, questions.length);
  }
  /** Shared WebUI/Pi CLI Cadence mode toggle with mandatory expectedRevision. */
  setMode(
    c: Extract<WorkbenchCommand, { kind: "cadence-mode" }>,
    caller: Caller | undefined,
  ): WorkbenchResult {
    let effects = true;
    try {
      effects = this.o.owner.state !== "idle";
      if (!caller) throw new ContractError("forbidden");
      if (effects) throw new ContractError("quarantine");
      const { state, file } = this.records.usable(c.conversationId);
      if (state.revision !== c.expectedRevision)
        throw new ContractError("stale");
      if (c.enabled && this.active.has(c.conversationId))
        throw new ContractError("conflict");
      const next: CadenceConversation = c.enabled
        ? {
            ...state,
            revision: state.revision + 1,
            enabled: true,
          }
        : {
            id: state.id,
            revision: state.revision + 1,
            enabled: false,
            head: state.head,
            runs: state.runs,
            ...(state.activeDeliveryRunId
              ? { activeDeliveryRunId: state.activeDeliveryRunId }
              : {}),
          };
      effects = true;
      this.o.conversations.bindControl(c.conversationId);
      this.save(next, file);
      return {
        kind: "cadence-mode",
        commandId: c.commandId,
        state: next,
      };
    } catch (error) {
      if (!effects && error instanceof ContractError)
        throw new UnacceptedConversationCommand(error.code);
      throw error;
    }
  }
  /** Publish a Design batch to the shared Owner control state (e.g. from Pi CLI)
   * with mandatory expectedRevision optimistic concurrency. */
  publishDesign(
    c: Extract<WorkbenchCommand, { kind: "cadence-design-publish" }>,
    caller: Caller | undefined,
  ): WorkbenchResult {
    let effects = true;
    try {
      effects = this.o.owner.state !== "idle";
      if (!caller) throw new ContractError("forbidden");
      if (effects) throw new ContractError("quarantine");
      const { state, file } = this.records.usable(c.conversationId);
      if (
        !state.enabled ||
        state.revision !== c.expectedRevision ||
        this.active.has(c.conversationId)
      )
        throw new ContractError("stale");
      if (sanitizeData(c.design, this.o.secrets()) !== canonicalJson(c.design))
        throw new ContractError("forbidden");
      const next: CadenceConversation = {
        ...state,
        revision: state.revision + 1,
        design: c.design,
      };
      effects = true;
      this.o.conversations.bindControl(c.conversationId);
      this.save(next, file);
      return {
        kind: "cadence-design-published",
        commandId: c.commandId,
        state: next,
      };
    } catch (error) {
      if (!effects && error instanceof ContractError)
        throw new UnacceptedConversationCommand(error.code);
      throw error;
    }
  }
  /** Save answers on the active Design batch; optional submit: true atomically
   * marks the batch submitted (used by Pi CLI inline submit). */
  editDesign(
    c: Extract<WorkbenchCommand, { kind: "cadence-design-edit" }>,
    caller: Caller | undefined,
  ): WorkbenchResult {
    let effects = true;
    try {
      effects = this.o.owner.state !== "idle";
      if (!caller) throw new ContractError("forbidden");
      if (effects) throw new ContractError("quarantine");
      const { state, file } = this.records.usable(c.conversationId);
      if (
        !state.enabled ||
        !state.design ||
        state.design.id !== c.designId ||
        state.revision !== c.revision ||
        this.active.has(c.conversationId) ||
        (c.submit === true && state.design.submitted) ||
        (state.design.anchor &&
          (c.head === undefined ||
            !this.designOnBranch(c.conversationId, c.head, state.design)))
      )
        throw new ContractError("stale");
      if (
        state.design.submitted &&
        this.o.workflows
          .activeRuns()
          .runs.some(
            (run) => run.phase !== "research" && state.runs.includes(run.id),
          )
      )
        throw new ContractError("conflict");
      const preserveSubmitted =
        c.revokeImageGrant === true &&
        c.submit === undefined &&
        state.design.submitted;
      const revised = reviseDesign(
        state.design,
        c.answers,
        c.submit === true || preserveSubmitted,
        { revokeImageGrant: c.revokeImageGrant === true },
      );
      const design =
        c.submit === true
          ? { ...revised, next: revised.next ?? "deliver" }
          : revised;
      const answers = design.answers;
      if (sanitizeData(answers, this.o.secrets()) !== canonicalJson(answers))
        throw new ContractError("forbidden");
      const next: CadenceConversation = {
        ...state,
        revision: state.revision + 1,
        design,
      };
      effects = true;
      this.o.conversations.bindControl(c.conversationId);
      this.save(next, file);
      return {
        kind: "cadence-design-edited",
        commandId: c.commandId,
        state: next,
      };
    } catch (error) {
      if (!effects && error instanceof ContractError)
        throw new UnacceptedConversationCommand(error.code);
      throw error;
    }
  }
  /** Clear an already-submitted discuss-only Design batch by exact identity
   * and expectedRevision (used when Pi CLI moves on to the next user turn). */
  clearDesign(
    c: Extract<WorkbenchCommand, { kind: "cadence-design-clear" }>,
    caller: Caller | undefined,
  ): WorkbenchResult {
    let effects = true;
    try {
      effects = this.o.owner.state !== "idle";
      if (!caller) throw new ContractError("forbidden");
      if (effects) throw new ContractError("quarantine");
      const { state, file } = this.records.usable(c.conversationId);
      if (
        !state.enabled ||
        state.revision !== c.expectedRevision ||
        this.active.has(c.conversationId) ||
        !state.design ||
        !state.design.submitted ||
        state.design.next !== "discuss" ||
        state.design.id !== c.designId ||
        state.design.revision !== c.designRevision
      )
        throw new ContractError("stale");
      const { design: _cleared, ...rest } = state;
      const next: CadenceConversation = {
        ...rest,
        revision: state.revision + 1,
      };
      effects = true;
      this.o.conversations.bindControl(c.conversationId);
      this.save(next, file);
      return {
        kind: "cadence-design-cleared",
        commandId: c.commandId,
        state: next,
      };
    } catch (error) {
      if (!effects && error instanceof ContractError)
        throw new UnacceptedConversationCommand(error.code);
      throw error;
    }
  }
}
