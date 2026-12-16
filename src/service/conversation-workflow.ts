/** Browser conversation control. A model can investigate/propose, never approve itself. */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { SHARED_CADENCE_INSTRUCTIONS } from "../cadence-instructions.ts";
import {
  buildCoordinatorContext,
  COORDINATOR_CONTEXT_BYTES,
  readableProposal,
} from "../coordinator-context.ts";
import { browserStatusToolInput } from "../coordinator-status.ts";
import { knowledgeToolInput } from "../coordinator-tools.ts";
import type { InputImage } from "../image-content.ts";
import { diagnosticText } from "../verification-diagnostics.ts";
import { sanitizeData, sanitizeText } from "../worker-redaction.ts";
import {
  ContractError,
  canonicalJson,
  closed,
  decodeId,
  parseWireJson,
} from "./contracts/core.ts";
import {
  type DesignDraft,
  designMessage,
  newDesign,
  recommendsDesign,
  reviseDesign,
  selectedAgreement,
  submittedChoices,
} from "./contracts/design.ts";
import type { ChoiceVersion } from "./contracts/models.ts";
import {
  type CadenceConversation,
  DESIGN_MESSAGE_BYTES,
  type DesignSubmission,
  decodeCadenceConversation,
  decodeSessionId,
  type KnowledgeLookup,
  type WorkbenchCommand,
  type WorkbenchResult,
} from "./contracts/workbench.ts";
import {
  recordedInvestigations,
  researchInput,
  type WorkflowPlan,
  type WorkflowProposal,
  type WorkflowRun,
  workflowPlanInput,
} from "./contracts/workflow.ts";
import type { ConversationContexts } from "./conversation-contexts.ts";
import {
  CONTROL_BYTES as BYTES,
  ConversationControls,
  CONTROL_SCHEMA as SCHEMA,
  type Usable,
} from "./conversation-controls.ts";
import type {
  DeliveredMessage,
  PublicationPin,
} from "./conversation-records.ts";
import type {
  ConversationControl,
  Conversations,
  DesignTurnOutcome,
} from "./conversations.ts";
import type { ServiceCoordination } from "./coordination.ts";
import type { OwnerModelChoice } from "./model-choice.ts";
import type { ServiceOwner } from "./owner.ts";
import type { Caller } from "./ports.ts";
import { type FileSnapshot, hash } from "./private-files.ts";
import { coordinatorKnowledge } from "./project-knowledge.ts";
import type { WorkbenchFiles } from "./workbench-files.ts";
import { UnacceptedConversationCommand } from "./workbench-send-refusal.ts";
import { projectChecks } from "./workflow-derived.ts";
import { gitRun, WorkflowRefusal } from "./workflow-git.ts";
import type { Workflows } from "./workflows.ts";

const EVIDENCE_BYTES = 16384;
/** Recent control projection only. Every run link is retained separately. */
const RECENT_RUNS = 200;
/** Each research answer's initial preview; cadence_status reads the retained
 * result by its exact run/step identity, preserving original capture limits. */
const ANSWER_BYTES = 4096;
/** UTF-16 units per retained-result page. Even fully escaped twice for the
 * private IPC reply, a page fits well below its unchanged 384 KiB bound. */
const RESULT_UNITS = 8192;
/** What the coordinator did wrong is named by the service; the rest is for it
 * to keep. One plan, corrected, never a reduced variant of it. */
const CORRECT_PLAN =
  "Nothing was published. Correct that exact field and publish the same plan again in this turn without dropping user requirements, splitting or reducing the plan.";
const PLAN_REFUSALS: Partial<Record<string, string>> = {
  stale:
    "The project, model selection or owner changed while publishing. No plan card was published; ask the user before trying again.",
  conflict:
    "The current project state conflicts with this plan (for example uncommitted changes in a declared target or its project context). No plan card was published; explain this to the user.",
  forbidden:
    "The plan contains a protected value or an unsafe path and cannot be shown for approval. No plan card was published. Do not retry blindly; explain this notice to the user.",
  capacity: "Workflow storage is unavailable. No plan card was published.",
  invalid:
    "The plan cannot use this delivery policy here (for example local-merge outside an existing Git branch). No plan card was published.",
  unavailable:
    "Git or the project state could not be observed. No plan card was published.",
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
export const BROWSER_COORDINATOR_INSTRUCTIONS = `${SHARED_CADENCE_INSTRUCTIONS}\nBROWSER: Ask for a goal on prefix-only entry. Users stop work with Stop. A refused call did nothing. Correct invalid/invalid-plan as above; explain other refusals without retrying. After publishing, briefly point to the plan card above the composer. Only Start implementation (开始实施) authorizes work. Never request typed approval.`;
const DESIGN_COORDINATOR_INSTRUCTIONS = `${BROWSER_COORDINATOR_INSTRUCTIONS}\nIn cadence_plan.outcomes associate each result with its answered question IDs in forQuestions and list its applicable execution conditions. The owner inserts the actual submitted choices, including custom answers, in those rows. These are binding agreement terms, not a preview: no material limit may be left only in design or acceptance. Keep implementation steps and unselected alternatives out of outcomes, decisions and assumptions.`;

/** File-instance proofs and deferred owner reads are not coordinator fields. */
function visibleDesign({
  publication,
  pendingPublication: _pending,
  prepared: _prepared,
  ...draft
}: DesignDraft) {
  return {
    ...draft,
    ...(publication
      ? {
          publication: {
            session: publication.session,
            entry: publication.entry,
          },
        }
      : {}),
  };
}

type Send = Extract<WorkbenchCommand, { kind: "cadence-send" }>;
type Approval = Extract<
  WorkbenchCommand,
  { kind: "cadence-prepare" | "cadence-approve" }
>;
type Revalidation = Extract<WorkbenchCommand, { kind: "cadence-revalidate" }>;
/** Explained, effect-free tool refusal the coordinator can relay. */
const refusal = (refused: string, notice: string) => ({ refused, notice });
/** Changing choices or continuing discussion retires the agreement even if
 * it predates design certificates. Keeping its bytes grants no authority. */
function retireDesignAgreement(state: CadenceConversation) {
  const previous =
    state.retiredProposal ?? (state.design?.submitted && state.proposal);
  return previous ? { retiredProposal: previous } : {};
}
export class ConversationWorkflow {
  readonly records: ConversationControls;
  /** conversationId -> active coordinator turn. */
  private readonly active = new Map<string, string>();
  /** Only for files without a durable generation. The card, not this pin,
   * owns the evidence; replacing the card releases the descriptor. */
  private readonly designPins = new Map<string, PublicationPin>();
  private readonly resultPins = new Map<string, PublicationPin>();
  private readonly grants = new Map<
    string,
    {
      caller: string;
      revision: number;
      conversationId: string;
      proposalId: string;
      digest: string;
      expiresAt: number;
      nativeGrant: string;
      design: boolean;
      head: string | null;
    }
  >();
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
      designPin: (id) => this.resultPins.get(id) ?? this.designPins.get(id),
      revokeDesignGrants: (id) => this.revokeGrants(id, true),
      hasDesignGrant: this.hasDesignGrant.bind(this),
      assertCurrent: () => o.owner.lease.assert(),
    });
  }
  private hasDesignGrant(
    id: string,
    revision: number,
    proposalId: string,
    deadline: number,
  ): boolean {
    const now = Date.now();
    let live = false;
    for (const [key, g] of this.grants) {
      if (
        g.conversationId !== id ||
        g.revision !== revision ||
        g.proposalId !== proposalId
      )
        continue;
      if (
        now < deadline &&
        this.o.workflows.hasGrant(g.nativeGrant, proposalId, g.digest, now)
      )
        live = true;
      else {
        // A wrapper isn't evidence if a separate executor prepare has
        // already retired its token, even if the clock has moved back.
        this.grants.delete(key);
        this.o.workflows.discardGrant(g.nativeGrant);
      }
    }
    return live;
  }
  /** Revoke every pending browser approval grant bound to `attachmentId`,
   * releasing its paired owner-side workflow grant without affecting running work. */
  detach(attachmentId: string): void {
    for (const [key, entry] of [...this.grants.entries()]) {
      try {
        const caller = JSON.parse(entry.caller) as { attachmentId?: unknown };
        if (caller.attachmentId === attachmentId) {
          this.grants.delete(key);
          this.o.workflows.discardGrant(entry.nativeGrant);
        }
      } catch {
        this.grants.delete(key);
        this.o.workflows.discardGrant(entry.nativeGrant);
      }
    }
  }
  /** Without a conversation, revoke all browser grants (quiesce/token rotation). */
  revokeGrants(conversationId?: string, designOnly = false): void {
    for (const [key, entry] of this.grants) {
      if (
        (designOnly && !entry.design) ||
        (conversationId !== undefined &&
          entry.conversationId !== conversationId)
      )
        continue;
      this.grants.delete(key);
      this.o.workflows.discardGrant(entry.nativeGrant);
    }
  }
  private save(state: CadenceConversation, file?: FileSnapshot) {
    this.o.owner.lease.assert();
    if (!Number.isSafeInteger(state.revision))
      throw new ContractError("capacity");
    const { notice: _projectionOnly, ...persisted } = {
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
      const pin = this.designPins.get(state.id);
      const draft = state.design ?? state.retainedDesign;
      if (
        pin &&
        pin.source !== (draft?.publication ?? draft?.pendingPublication)?.source
      ) {
        this.designPins.delete(state.id);
        pin.release();
      }
      const resultPin = this.resultPins.get(state.id);
      if (
        resultPin &&
        !(
          state.designSubmission?.status === "ready" &&
          resultPin.source === state.designSubmission.source
        )
      ) {
        this.resultPins.delete(state.id);
        resultPin.release();
      }
    } catch (e) {
      this.o.owner.quarantine();
      throw e;
    }
  }
  async knowledge(source: KnowledgeLookup) {
    if ("investigation" in source)
      return this.o.workflows.investigationSummary(source.investigation);
    if (!this.o.cwd) throw new ContractError("unavailable");
    if ("checkout" in source) {
      const entries = source.checkout.map((path) => ({
        path,
        kind: this.o.files.dependencyEntry(path),
      }));
      // Planning needs placement, not a repository-wide status scan. The plan
      // publisher observes the actual proposed paths, index and commit identity.
      const [head, branch] = await Promise.all([
        gitRun(this.o.cwd, [
          "--no-lazy-fetch",
          "rev-parse",
          "--verify",
          "HEAD",
        ]),
        gitRun(this.o.cwd, ["symbolic-ref", "--quiet", "HEAD"]),
      ]);
      return {
        checkout: sanitizeText(this.o.cwd, this.o.secrets()),
        head: head.code === 0 ? head.stdout.trim() : null,
        branch:
          branch.code === 0
            ? sanitizeText(branch.stdout.trim(), this.o.secrets())
            : null,
        entries,
        notice:
          "Preparation evidence only. cadence_plan requires Git commit identity for local delivery; unrelated dirty files do not require a clean checkout. Omit plan.links for local-merge (when policy.installs is false) to let the owner auto-discover ignored node_modules, pass [] to disable, or list explicit paths; use setup only for non-link commands.",
      };
    }
    return coordinatorKnowledge(this.o.cwd, source, this.o.secrets(), (path) =>
      this.o.files.read(path),
    );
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
  /** Best-effort link of an uncertain admission; never a retry. */
  private attach(conversationId: string, runId: string, consume: boolean) {
    try {
      const current = this.records.usable(conversationId);
      if (current.state.runs.includes(runId)) return;
      const {
        design: _retired,
        designSubmission: _consumed,
        ...withoutDesign
      } = current.state;
      this.save(
        {
          ...(consume ? withoutDesign : current.state),
          revision: current.state.revision + 1,
          ...(consume ? { proposal: null } : {}),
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
    return {
      ...run,
      goal: clip(run.goal, 320),
      notice: clip(run.notice, 512),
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
  /** A settled research run as its coordinator reads it: one entry per
   * question in the order asked, each the last step that asked it (a failed
   * question is asked a second time), with what an agreement names it by. */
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
            hint: "Truncated answers retain full output on the owner; call cadence_status with a question's result { runId, stepId } before asking another investigation.",
          }
        : {}),
      questions: items,
    };
  }
  /** Read only the current conversation's retained, freshly redacted result.
   * A continuation binds the exact projection so changed redaction cannot
   * silently splice pages from different observations. */
  private result(current: Usable, args: unknown) {
    let runId: string, stepId: string, offset: number, digest: unknown;
    try {
      const input = closed(args, [
        "runId",
        "stepId",
        ...["offset", "digest"].filter((key) =>
          Object.hasOwn((args ?? {}) as object, key),
        ),
      ]);
      runId = decodeId(input.runId);
      if (!current.state.runs.includes(runId))
        throw new Error("runId: use a run recorded in this conversation");
      if (
        typeof input.stepId !== "string" ||
        !input.stepId ||
        input.stepId.length > 160
      )
        throw new Error(
          "stepId: use the exact step from the research result or status",
        );
      stepId = input.stepId;
      offset = input.offset === undefined ? 0 : (input.offset as number);
      digest = offset === 0 && input.digest === "" ? undefined : input.digest;
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new Error(
          "offset: use the nonnegative position returned in next",
        );
      if (
        (offset > 0 || digest !== undefined) &&
        (typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest))
      )
        throw new Error(
          "digest: pass the exact next object to continue reading",
        );
    } catch (error) {
      return refusal(
        "invalid",
        `${error instanceof Error && !(error instanceof ContractError) ? error.message : "runId/stepId: supply a recorded result identity, with only offset and digest for continuation"}. No work started.`,
      );
    }
    try {
      const detail = this.o.workflows.detail(runId, stepId);
      if (detail.kind !== "file") throw new ContractError("unavailable");
      const identity = hash(
        JSON.stringify({
          runId,
          stepId,
          text: detail.text,
          limited: detail.limited,
        }),
      );
      if (digest !== undefined && digest !== identity)
        return refusal(
          "changed-result",
          "The retained result projection changed. Read this result again from offset 0; do not combine its previous pages or repeat the investigation.",
        );
      if (
        offset > detail.text.length ||
        (offset > 0 && /^[\udc00-\udfff]/u.test(detail.text.slice(offset)))
      )
        return refusal(
          "invalid",
          "offset: use the position returned in next, without splitting a Unicode character.",
        );
      let end = Math.min(offset + RESULT_UNITS, detail.text.length);
      if (
        end < detail.text.length &&
        /[\ud800-\udbff]$/u.test(detail.text.slice(offset, end))
      )
        end--;
      return {
        runId,
        stepId,
        offset,
        digest: identity,
        text: detail.text.slice(offset, end),
        limited: detail.limited,
        next:
          end < detail.text.length
            ? { runId, stepId, offset: end, digest: identity }
            : null,
        ...(end < detail.text.length
          ? {
              hint: "More retained output follows; call cadence_status with next unchanged to continue.",
            }
          : {}),
      };
    } catch {
      return refusal(
        "unavailable",
        "No retained result can be read for this step. This is not evidence of completion or permission to repeat work.",
      );
    }
  }
  /** Paginated read of the current pending proposal in full, freshly redacted
   * and digest-bound so multi-page reads never splice across revisions. */
  private proposalPage(proposal: WorkflowProposal | null, args: unknown) {
    let offset: number, digest: unknown;
    try {
      const input = closed(args, [
        "proposal",
        ...["offset", "digest"].filter((key) =>
          Object.hasOwn((args ?? {}) as object, key),
        ),
      ]);
      if (input.proposal !== true)
        throw new Error(
          "proposal: pass true to read the current pending proposal",
        );
      offset = input.offset === undefined ? 0 : (input.offset as number);
      digest = offset === 0 && input.digest === "" ? undefined : input.digest;
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new Error(
          "offset: use the nonnegative position returned in next",
        );
      if (
        (offset > 0 || digest !== undefined) &&
        (typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest))
      )
        throw new Error(
          "digest: pass the exact next object to continue reading",
        );
    } catch (error) {
      return refusal(
        "invalid",
        `${error instanceof Error && !(error instanceof ContractError) ? error.message : "proposal: pass { proposal: true }, with only offset and digest for continuation"}. No work started.`,
      );
    }
    if (!proposal)
      return {
        proposal: null,
        notice: "No current pending proposal.",
      };
    const text = sanitizeText(readableProposal(proposal), this.o.secrets());
    const identity = hash(
      JSON.stringify({
        proposalId: proposal.id,
        digest: proposal.digest,
        text,
      }),
    );
    if (digest !== undefined && digest !== identity)
      return refusal(
        "changed-result",
        "The current proposal changed. Read it again from offset 0; do not combine pages from an earlier proposal.",
      );
    if (
      offset > text.length ||
      (offset > 0 && /^[\udc00-\udfff]/u.test(text.slice(offset)))
    )
      return refusal(
        "invalid",
        "offset: use the position returned in next, without splitting a Unicode character.",
      );
    let end = Math.min(offset + RESULT_UNITS, text.length);
    if (end < text.length && /[\ud800-\udbff]$/u.test(text.slice(offset, end)))
      end--;
    return {
      proposalId: proposal.id,
      proposalDigest: proposal.digest,
      offset,
      digest: identity,
      text: text.slice(offset, end),
      next:
        end < text.length
          ? { proposal: true, offset: end, digest: identity }
          : null,
      ...(end < text.length
        ? {
            hint: "More proposal text follows; call cadence_status with next unchanged to continue.",
          }
        : {}),
    };
  }
  /** Atomically exits Cadence mode when admitting an ordinary message turn. */
  exitAndSend(
    c: Extract<WorkbenchCommand, { kind: "send" }>,
    beforeAccept?: () => void,
    claimImages?: () => InputImage[],
  ): WorkbenchResult {
    // A lost reply observes its original acceptance before freshness checks.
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
      proposal: null,
      runs: state.runs,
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
    // Leaving needs no model and no credentials: only a turn that will reach
    // the coordinator reads the owner's secrets and the project's route table.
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
    // A lost reply observes its original acceptance before freshness checks.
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
    const turn = (design?: DesignDraft) =>
      this.turnControl(c, { state, file }, secrets, recommendation, design);
    const retained = recommendation ? state.retainedDesign : undefined;
    const control = turn(enabled ? (state.design ?? retained) : undefined);
    // A hidden card is not the subject of a recommendation on another branch.
    // Choose the ordinary discussion there, against the actual admitted file.
    if (retained) control.offPublicationBranch = () => turn();
    return this.o.conversations.send(input, control, beforeAccept, claimImages);
  }
  private turnControl(
    c: Send,
    { state, file }: Usable,
    secrets: readonly string[],
    recommendation: boolean,
    design?: DesignDraft,
  ): ConversationControl {
    const enabled = c.intent !== "exit";
    const submitting = c.intent === "design" || (design && recommendation);
    if (submitting) {
      if (!design || !state.enabled) throw new ContractError("stale");
      if (design.pendingPublication) {
        const publication = this.o.conversations.records.resolvePublication(
          c.conversationId,
          design,
          this.designPins.get(c.conversationId),
        );
        if (publication) {
          const { pendingPublication: _verified, ...card } = design;
          design = { ...card, publication };
        }
      }
      const submitted = reviseDesign(design, design.answers, true);
      if (
        c.intent === "design" &&
        (design.submitted ||
          submitted.answers.length !== design.answers.length ||
          c.text !== designMessage(submitted, DESIGN_MESSAGE_BYTES))
      )
        throw new ContractError("stale");
      design = submitted;
    }
    const submission =
      submitting && design
        ? {
            conversationId: c.conversationId,
            commandId: c.commandId,
            designId: design.id,
            designRevision: design.revision,
            status: "waiting" as const,
          }
        : undefined;
    let candidate: WorkflowProposal | null = null;
    const next: CadenceConversation = {
      id: state.id,
      revision: state.revision + 1,
      enabled,
      head: c.commandId,
      // Ordinary plans survive discussion. A design result never inherits a
      // later head: that message can discuss it or propose a different plan.
      ...(design
        ? { design, ...retireDesignAgreement(state) }
        : enabled && state.retainedDesign
          ? { retainedDesign: state.retainedDesign }
          : {}),
      ...(submission ? { designSubmission: submission } : {}),
      proposal:
        enabled && !submitting && !design?.submitted ? state.proposal : null,
      runs: state.runs,
    };
    let confirmedPublication: DesignDraft | undefined;
    let message:
      | (DeliveredMessage & { batches: Map<string, string[]> })
      | undefined;
    const scope = (origin: DeliveredMessage | undefined) => {
      // A failed observation cannot use the last message's evidence, but is
      // not a delivery of a different message either.
      if (!origin) return undefined;
      if (
        message?.commandId !== origin.commandId ||
        message.user !== origin.user ||
        message.source !== origin.source
      )
        message = { ...origin, batches: new Map() };
      return message;
    };
    let publishedCard: { origin: DeliveredMessage; id: string } | undefined;
    const originals = new Set<Promise<unknown>>();
    const shownProposal = next.proposal;
    const projectRoot = this.o.cwd;
    let invalidCursor: string | undefined;
    let rejectedDesign: { key: string; notice: string } | undefined;
    const control: ConversationControl = {
      instructions: submission
        ? DESIGN_COORDINATOR_INSTRUCTIONS
        : BROWSER_COORDINATOR_INSTRUCTIONS,
      ...(enabled
        ? {
            context: (execution) =>
              buildCoordinatorContext({
                execution,
                runs: state.runs,
                recent: state.runs.slice(-3).map((id) => {
                  try {
                    return this.run(id);
                  } catch {
                    return { id };
                  }
                }),
                proposal: shownProposal,
                design,
                projectRoot,
                secrets,
              }),
          }
        : {
            reply:
              "Cadence is off. Accepted work continues; exit does not cancel it.",
          }),
      explicitRecommendation: recommendation,
      publication: submitting ? design?.publication : undefined,
      pin: submitting ? this.designPins.get(c.conversationId) : undefined,
      accept: (fromPublication) => {
        if (fromPublication) confirmedPublication = design;
        this.o.conversations.bindControl(c.conversationId);
        this.save(next, file);
        if (enabled) this.active.set(c.conversationId, c.commandId);
      },
      onTool: (name, args, signal, delivered) => {
        const original = (async () => {
          // A replacement attempt supersedes the staged result even if its
          // validation, model check or publication refuses before staging it.
          if (
            submission &&
            (name === "cadence_plan" || name === "cadence_design")
          )
            candidate = null;
          if (
            signal.aborted ||
            this.active.get(c.conversationId) !== c.commandId
          )
            throw new ContractError("stale");
          const current = this.records.usable(c.conversationId);
          if (!current.state.enabled || current.state.head !== c.commandId)
            throw new ContractError("stale");
          if (name === "cadence_status") {
            let effectiveArgs: Record<string, unknown>;
            try {
              effectiveArgs = browserStatusToolInput(args);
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
            const readingProposal = effectiveArgs.proposal === true;
            if (Object.keys(effectiveArgs).length) {
              const proposal = candidate ?? current.state.proposal;
              const page = readingProposal
                ? this.proposalPage(proposal, effectiveArgs)
                : this.result(current, effectiveArgs);
              const bad =
                "refused" in page &&
                page.refused === "invalid" &&
                /^(offset|digest):/u.test(page.notice);
              const key = bad ? canonicalJson(effectiveArgs) : undefined;
              if (key && key === invalidCursor) {
                const first = readingProposal
                  ? this.proposalPage(proposal, { proposal: true })
                  : this.result(current, {
                      runId: (effectiveArgs as { runId: unknown }).runId,
                      stepId: (effectiveArgs as { stepId: unknown }).stepId,
                    });
                if (!("refused" in first))
                  return {
                    ...first,
                    restarted: true,
                    notice:
                      "Repeated invalid cursor. This is a fresh first page; discard earlier pages and continue with next.",
                  };
              }
              invalidCursor = key;
              return page;
            }
            closed(effectiveArgs, []);
            const draft = current.state.design;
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
          if (name === "cadence_knowledge") {
            if (!this.o.cwd)
              return refusal("unavailable", "Project directory unavailable.");
            let source: KnowledgeLookup;
            try {
              source = knowledgeToolInput(args);
            } catch (error) {
              return refusal(
                "invalid",
                diagnosticText(
                  error instanceof Error
                    ? error.message
                    : "Expected a knowledge lookup.",
                  512,
                  this.o.secrets(),
                ),
              );
            }
            try {
              return await this.knowledge(source);
            } catch (error) {
              if (this.o.owner.state !== "idle") throw error;
              const field =
                "checkout" in source
                  ? "checkout"
                  : "investigation" in source
                    ? "investigation"
                    : "path";
              const code =
                error instanceof ContractError ? error.code : "unavailable";
              return refusal(
                code,
                field === "checkout"
                  ? "checkout: the owner could not observe that entry. Name an allowed dependency directly, not through a linked ancestor."
                  : `${field}: the owner could not read that source; use an allowed project source.`,
              );
            }
          }
          const delivery = delivered();
          const origin = scope(delivery);
          const investigations = origin
            ? [...origin.batches.values()].flat()
            : [];
          if (name === "cadence_design") {
            // A replacement must retire the staged plan even for an unchanged refusal.
            // Embedded agreements depend on current project checks. Do not
            // cache a refusal for mutable inputs, even within the same Send.
            const key = Object.hasOwn(args ?? {}, "agreement")
              ? undefined
              : hash(
                  canonicalJson([current.state.revision, investigations, args]),
                );
            if (key && rejectedDesign?.key === key)
              return refusal(
                "invalid",
                `Unchanged invalid design. ${rejectedDesign.notice}`,
              );
            let design: DesignDraft;
            try {
              design = newDesign(
                randomUUID(),
                args,
                current.state.design,
                Date.now(),
                investigations,
                (extra) =>
                  projectRoot ? projectChecks(projectRoot, extra) : extra,
              );
            } catch (error) {
              const notice = diagnosticText(
                error instanceof Error
                  ? error.message
                  : "questions: invalid design",
                512,
                this.o.secrets(),
              );
              rejectedDesign = key ? { key, notice } : undefined;
              return refusal("invalid", notice);
            }
            rejectedDesign = undefined;
            const encoded = canonicalJson(design);
            if (sanitizeData(design, this.o.secrets()) !== encoded)
              return refusal("forbidden", "Design contains protected text.");
            const {
              designSubmission: _replaced,
              retainedDesign: _retired,
              ...kept
            } = current.state;
            this.save(
              {
                ...kept,
                design,
                proposal: null,
                revision: current.state.revision + 1,
              },
              current.file,
            );
            publishedCard = origin ? { origin, id: design.id } : undefined;
            // A composable questionnaire needs the same settled writer evidence as
            // a plan turn. A tool call alone cannot authorize even its preparation.
            if (
              !submission &&
              origin?.commandId === c.commandId &&
              design.agreement
            ) {
              control.finishDesign = (outcome) => {
                if (outcome.status !== "completed" || outcome.planReceipt)
                  return;
                const { state, file } = this.records.usable(c.conversationId);
                const card = state.design;
                if (
                  !card ||
                  card.id !== design.id ||
                  !card.publication ||
                  card.publication.source !== outcome.source ||
                  state.head !== c.commandId ||
                  state.proposal
                )
                  return;
                this.save(
                  {
                    ...state,
                    revision: state.revision + 1,
                    design: {
                      ...card,
                      prepared: {
                        model: c.model,
                        commandId: c.commandId,
                        leaf: outcome.leaf,
                        fileSeal: outcome.fileSeal,
                      },
                    },
                  },
                  file,
                );
              };
            }
            return {
              designId: design.id,
              notice:
                "Design choices published. Finish this turn and wait for the user's batch submission; do not ask for a typed answer.",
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
          if (name === "cadence_plan") {
            const bound =
              delivery?.commandId === c.commandId && delivery.fromPublication
                ? confirmedPublication
                : undefined;
            return this.plan(
              current,
              args,
              epoch,
              model,
              investigations,
              bound,
              submission && design
                ? {
                    answers: submittedChoices(design),
                    record: (proposal) => {
                      if (bound) candidate = proposal;
                    },
                  }
                : undefined,
            );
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
              // A new delivery retires the old batch. A read gap does not:
              // plan/design must independently prove delivery before using it.
              scope(delivered());
              return message === origin;
            },
          );
        })();
        const tracked = original.finally(() => originals.delete(tracked));
        originals.add(tracked);
        return tracked;
      },
      ...(submission
        ? {
            finishDesign: (outcome: DesignTurnOutcome) => {
              const { state, file } = this.records.usable(c.conversationId);
              const pending = state.designSubmission;
              if (
                pending?.status !== "waiting" ||
                pending.commandId !== submission.commandId ||
                pending.designId !== submission.designId ||
                pending.designRevision !== submission.designRevision
              )
                return;
              const proposal =
                outcome.status === "completed" &&
                candidate &&
                outcome.planReceipt?.proposalId === candidate.id &&
                outcome.planReceipt.digest === candidate.digest
                  ? candidate
                  : null;
              const designSubmission: DesignSubmission =
                outcome.status === "completed" && proposal
                  ? {
                      ...submission,
                      status: "ready",
                      leaf: outcome.leaf,
                      source: outcome.source,
                      fileSeal: outcome.fileSeal,
                      sourceProposalId: proposal.id,
                      proposalId: proposal.id,
                      digest: proposal.digest,
                    }
                  : {
                      ...submission,
                      status:
                        outcome.status === "completed"
                          ? "no-plan"
                          : outcome.status,
                    };
              const { retiredProposal, ...kept } = state;
              this.save(
                {
                  ...kept,
                  ...(!proposal && retiredProposal ? { retiredProposal } : {}),
                  revision: state.revision + 1,
                  designSubmission,
                  proposal,
                },
                file,
              );
              if (
                designSubmission.status === "ready" &&
                outcome.status === "completed" &&
                outcome.takePin
              ) {
                this.resultPins.set(state.id, outcome.takePin());
              }
            },
          }
        : {}),
      settle: async (publication) => {
        try {
          await Promise.allSettled(originals);
          if (
            publishedCard &&
            this.active.get(c.conversationId) === c.commandId
          ) {
            const { state, file } = this.records.usable(c.conversationId);
            if (
              state.enabled &&
              state.head === c.commandId &&
              state.design?.id === publishedCard.id
            ) {
              const binding = publication(
                publishedCard.origin,
                publishedCard.id,
              );
              if (binding) {
                const { pin, ...record } = binding;
                try {
                  this.save(
                    {
                      ...state,
                      revision: state.revision + 1,
                      design: { ...state.design, ...record },
                    },
                    file,
                  );
                } catch (error) {
                  pin?.release();
                  throw error;
                }
                if (pin) this.designPins.set(state.id, pin);
              }
            }
          }
        } finally {
          if (this.active.get(c.conversationId) === c.commandId)
            this.active.delete(c.conversationId);
        }
      },
    };
    return control;
  }
  private plan(
    current: Usable,
    args: unknown,
    epoch: string,
    model: ChoiceVersion,
    investigations: string[],
    submission?: DesignDraft,
    stage?: {
      answers: ReadonlyMap<string, string>;
      record(proposal: WorkflowProposal): void;
    },
  ) {
    const draft = current.state.design;
    if (draft && !draft.submitted)
      return refusal(
        "design-pending",
        "The user is editing the displayed questions. Finish this turn; the user submits the batch.",
      );
    const inherited =
      submission &&
      draft?.investigations &&
      canonicalJson(draft) === canonicalJson(submission)
        ? draft.investigations
        : undefined;
    let plan: WorkflowPlan;
    try {
      plan = workflowPlanInput(args, {
        projectChecks: (extra) =>
          this.o.cwd ? projectChecks(this.o.cwd, extra) : extra,
        current: investigations,
        design: inherited,
        answers: stage?.answers,
      });
    } catch (error) {
      return refusal(
        "invalid-plan",
        `${diagnosticText(error instanceof Error && !(error instanceof ContractError) ? error.message : "plan: is not valid", 512, this.o.secrets())}. ${CORRECT_PLAN}`,
      );
    }
    if (stage && !plan.outcomes)
      return refusal(
        "invalid-plan",
        `outcomes: provide the selected results and their conditions for this design submission. ${CORRECT_PLAN}`,
      );
    // An investigation reference that names no recorded answer gives the planner nothing.
    for (const [i, id] of (plan.investigations ?? []).entries())
      if (!this.o.workflows.investigated(id))
        return refusal(
          "invalid-plan",
          `investigations[${i}]: no answer is recorded under "${id}". ${CORRECT_PLAN}`,
        );
    let published: WorkbenchResult;
    try {
      // Publication writes nothing before all of its checks pass. Another
      // active workflow does not block it: approval re-binds the observation.
      published = this.o.workflows.command(randomUUID(), epoch, {
        action: "propose",
        plan,
        model,
      });
    } catch (error) {
      if (this.o.owner.state !== "idle") throw error;
      const code = error instanceof ContractError ? error.code : "invalid-plan";
      const said =
        error instanceof ContractError
          ? error instanceof WorkflowRefusal
            ? error.detail
            : undefined
          : error instanceof Error
            ? error.message
            : undefined;
      return refusal(
        code,
        said
          ? `${diagnosticText(said.replace(/[.\s]+$/u, ""), 512, this.o.secrets())}. ${code === "invalid-plan" ? CORRECT_PLAN : "No plan card was published."}`
          : (PLAN_REFUSALS[code] ??
              `The plan was not published (${code}). No plan card was published.`),
      );
    }
    if (published.kind !== "workflow" || published.response.type !== "proposal")
      throw new ContractError("unavailable");
    const proposal = published.response.proposal;
    if (stage) {
      // Publishing consumes bound research once, even while the proposal
      // itself is still awaiting the final tool receipt and turn settlement.
      if (inherited && draft) {
        // The research is spent. The card's publication still identifies the
        // branch for a corrected plan, edited answers or an explicit return.
        const { investigations: _consumed, ...card } = draft;
        this.save(
          {
            ...current.state,
            revision: current.state.revision + 1,
            design: card,
          },
          current.file,
        );
      }
      stage.record(proposal);
    } else {
      // A subsequent discussion can publish an ordinary replacement; it
      // cannot certify that proposal as the previous submitted choices.
      const {
        design: _superseded,
        retiredProposal: _previous,
        ...state
      } = current.state;
      this.save(
        {
          ...state,
          // An unrelated Send cannot consume the original design's research.
          ...(draft?.investigations ? { retainedDesign: draft } : {}),
          revision: state.revision + 1,
          proposal,
        },
        current.file,
      );
    }
    const baseline = {
      ...plan,
      ...(proposal.plan.runnerInputs
        ? { runnerInputs: proposal.plan.runnerInputs }
        : {}),
      ...(proposal.plan.testFile ? { testFile: proposal.plan.testFile } : {}),
      ...(proposal.plan.testFiles
        ? { testFiles: proposal.plan.testFiles }
        : {}),
      ...(plan.links === undefined && proposal.plan.links !== undefined
        ? { links: proposal.plan.links }
        : {}),
      ...(plan.build === undefined && proposal.plan.build !== undefined
        ? { build: proposal.plan.build }
        : {}),
    };
    const redacted = canonicalJson(proposal.plan) !== canonicalJson(baseline);
    const discoveredLinks =
      plan.links === undefined && (proposal.plan.links?.length ?? 0) > 0
        ? proposal.plan.links
        : undefined;
    return {
      proposalId: proposal.id,
      digest: proposal.digest,
      redacted,
      checks: proposal.plan.checks.map((c) => c.name),
      build: (proposal.plan.build ?? []).map((c) => c.name),
      ...(proposal.plan.links?.length ? { links: proposal.plan.links } : {}),
      notice: [
        stage
          ? "Candidate plan recorded. Finish this turn normally to display it for human approval. No execution has been authorized."
          : "Complete plan displayed for human approval. No execution has been authorized.",
        ...(redacted
          ? [
              "The owner redacted credential-like text; inspect cadence_status({ proposal: true }) for exact displayed bytes.",
            ]
          : []),
        ...(discoveredLinks
          ? [
              `Owner auto-discovered managed dependency links: ${discoveredLinks.map((l) => l.path).join(", ")}.`,
            ]
          : []),
      ].join(" "),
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
    // Keep this conversation focused on its accepted task; other conversations
    // investigate concurrently under the shared checkout read gate.
    const busy = this.o.workflows
      .activeRuns()
      .runs.filter(
        (r) => r.phase !== "research" && current.state.runs.includes(r.id),
      )
      .map((r) => r.id);
    if (busy.length)
      return refusal(
        "checkout-busy",
        `This conversation has an approved workflow (${busy.join(", ")}). Wait for it to settle or open another conversation for a separate task; meanwhile use cadence_status. Nothing was started.`,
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
      this.attach(conversationId, id, false);
      throw error;
    }
    // Linked only after admission, so a refused dispatch leaves no phantom ID.
    this.save(
      {
        ...current.state,
        revision: current.state.revision + 1,
        runs: [...current.state.runs, id],
      },
      current.file,
    );
    // Admission transferred ownership to Workflows. A bridge/observer abort has
    // no cancellation authority. Join the original even if nobody can receive
    // its result; explicit workflow Cancel and owner Stop remain independent.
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
    // Every question's answer, or why it has none, each within its bound.
    return this.answers(run, questions.length);
  }
  /** An explicit preparation action, never approval. No model prompt, grant,
   * worktree or worker is created. Both the conversation and model intent are
   * checked before restoring/installing that exact displayed model. */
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
        this.active.has(c.conversationId)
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
      const design = reviseDesign(state.design, c.answers, false);
      const answers = design.answers;
      if (sanitizeData(answers, this.o.secrets()) !== canonicalJson(answers))
        throw new ContractError("forbidden");
      const { designSubmission: _obsolete, ...retained } = state;
      const next: CadenceConversation = {
        ...retained,
        ...retireDesignAgreement(state),
        revision: state.revision + 1,
        proposal: null,
        design,
      };
      const prepared = design.prepared,
        source = design.publication?.source;
      if (
        prepared &&
        source &&
        prepared.commandId === state.head &&
        prepared.model.epoch === this.o.owner.lease.registration.epoch
      ) {
        const plan = selectedAgreement(design);
        if (plan) {
          const records = this.o.conversations.records;
          const { commandId, leaf, fileSeal, model } = prepared;
          const pin = this.designPins.get(state.id);
          if (
            records.liveFor(state.id) ||
            records.approvalHead(state.id, commandId, { source, pin }) !==
              leaf ||
            records.designLeafSeal(
              state.id,
              commandId,
              leaf,
              source,
              pin,
              "fresh",
            ) !== fileSeal
          )
            throw new ContractError("stale");
          if (
            plan.investigations?.some(
              (id) => !this.o.workflows.investigated(id),
            )
          )
            throw new ContractError("stale");
          const result = this.o.workflows.command(randomUUID(), model.epoch, {
            action: "propose",
            model,
            plan,
          });
          if (result.kind !== "workflow" || result.response.type !== "proposal")
            throw new ContractError("unavailable");
          const proposal = result.response.proposal;
          delete next.retiredProposal;
          next.proposal = proposal;
          next.design = { ...design, submitted: true };
          next.designSubmission = {
            status: "ready",
            conversationId: state.id,
            designId: design.id,
            designRevision: design.revision,
            commandId,
            leaf,
            source,
            fileSeal,
            sourceProposalId: proposal.id,
            proposalId: proposal.id,
            digest: proposal.digest,
          };
        }
      }
      effects = true;
      this.revokeGrants(state.id, true);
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
  revalidate(c: Revalidation, caller: Caller | undefined): WorkbenchResult {
    let effects = true;
    try {
      effects = this.o.owner.state !== "idle";
      if (!caller || !this.o.contexts) throw new ContractError("forbidden");
      if (this.o.owner.state !== "idle") throw new ContractError("quarantine");
      const { state, file, head } = this.approvalContext(c);
      const proposal = state.proposal;
      if (!proposal) throw new ContractError("stale");
      const location = { id: c.context.id, cwd: c.context.cwd };
      const { context } = this.o.contexts.records.read(location);
      if (
        head !== c.head ||
        c.context.id !== c.conversationId ||
        canonicalJson(context) !== canonicalJson(c.context) ||
        proposal.cwd !== context.cwd
      )
        throw new ContractError("stale");
      const choice = this.o.contexts.choose(
        location,
        c.expected,
        c.model,
        false,
        () => {
          effects = true;
        },
      );
      effects = true;
      const refreshed = this.o.workflows.revalidate(
        c.commandId,
        proposal,
        choice.version,
      );
      const submission = state.designSubmission;
      if (
        submission?.status === "ready" &&
        (refreshed.revalidatedFrom !== proposal.id ||
          canonicalJson(refreshed.plan) !== canonicalJson(proposal.plan))
      )
        throw new ContractError("stale");
      const next: CadenceConversation = {
        ...state,
        revision: state.revision + 1,
        proposal: refreshed,
      };
      if (submission?.status === "ready") {
        const { grantExpiresAt: _oldBinding, ...source } = submission;
        next.designSubmission = {
          ...source,
          proposalId: refreshed.id,
          digest: refreshed.digest,
        };
      }
      this.save(next, file);
      // Retire obsolete grants without transferring them to the new binding.
      this.revokeGrants(state.id);
      return {
        kind: "cadence-revalidated",
        commandId: c.commandId,
        state: next,
      };
    } catch (error) {
      if (!effects && error instanceof ContractError)
        throw new UnacceptedConversationCommand(error.code);
      throw error;
    }
  }
  approval(c: Approval, caller: Caller | undefined): WorkbenchResult {
    if (!caller) throw new ContractError("forbidden");
    const evidence = join(
      this.records.root,
      decodeSessionId(c.conversationId),
      "approvals",
      `${decodeId(c.commandId)}.json`,
    );
    // Only a never-attempted command refused before its evidence write is
    // reported as having no effect.
    let effects = true;
    try {
      effects = this.o.owner.state !== "idle";
      if (c.kind === "cadence-approve") {
        const prior = this.o.coordination.files.read(evidence, EVIDENCE_BYTES);
        if (prior || this.exists(c.commandId)) {
          effects = true;
          return this.receipt(c, prior);
        }
      }
      return this.decide(c, caller, evidence, () => {
        effects = true;
      });
    } catch (error) {
      if (!effects && error instanceof ContractError)
        throw new UnacceptedConversationCommand(error.code);
      throw error;
    }
  }
  /** A repeated approval observes its original run; it never executes again. */
  private receipt(
    c: Extract<Approval, { kind: "cadence-approve" }>,
    prior: FileSnapshot | undefined,
  ): WorkbenchResult {
    if (!prior) throw new ContractError("conflict");
    const record = parseWireJson(prior.bytes.toString("utf8"), EVIDENCE_BYTES);
    const saved = closed(record, [
      "commandId",
      "conversationId",
      "revision",
      "proposalId",
      "digest",
      "caller",
      "epoch",
      "at",
      ...(Object.hasOwn(record ?? {}, "choices") ? ["choices"] : []),
    ]);
    if (
      saved.commandId !== c.commandId ||
      saved.conversationId !== c.conversationId ||
      saved.revision !== c.revision ||
      saved.proposalId !== c.proposalId ||
      saved.digest !== c.digest
    )
      throw new ContractError("conflict");
    return {
      ...this.o.workflows.view(c.commandId),
      commandId: c.commandId,
    } as WorkbenchResult;
  }
  private approvalContext(c: Approval | Revalidation) {
    const { state, file } = this.records.usable(c.conversationId);
    // The browser's last message belongs to the newest run: the coordinator
    // turn this mode names, with every message sent into it, all settled.
    const latest = this.o.conversations.records.latestRun(c.conversationId);
    if (
      !state.enabled ||
      c.revision !== state.revision ||
      !state.proposal ||
      state.proposal.id !== c.proposalId ||
      state.proposal.digest !== c.digest ||
      !latest ||
      latest.commandId !== state.head ||
      !latest.settled ||
      this.active.has(c.conversationId)
    )
      throw new ContractError("stale");
    const s = state.designSubmission;
    let head: string | null;
    try {
      head = this.o.conversations.records.approvalHead(
        c.conversationId,
        latest.commandId,
        s?.status === "ready" && s.source
          ? {
              source: s.source,
              pin:
                this.resultPins.get(state.id) ?? this.designPins.get(state.id),
            }
          : undefined,
      );
      if (state.design) {
        if (
          !state.proposal.plan.outcomes?.length ||
          s?.status !== "ready" ||
          s.leaf !== head
        )
          throw new ContractError("stale");
        const bound = this.o.workflows.proposal(s.proposalId);
        if (canonicalJson(bound) !== canonicalJson(state.proposal))
          throw new ContractError("stale");
        // A delivery target may change the digest, but equal plan bytes alone
        // would also match an unrelated proposal. Follow the immutable owner
        // bindings back to the proposal this submission actually published.
        const seen = new Set<string>();
        let ancestor = bound;
        while (ancestor.revalidatedFrom) {
          if (seen.has(ancestor.id)) throw new ContractError("stale");
          seen.add(ancestor.id);
          ancestor = this.o.workflows.proposal(ancestor.revalidatedFrom);
          if (canonicalJson(ancestor.plan) !== canonicalJson(bound.plan))
            throw new ContractError("stale");
        }
        if (ancestor.id !== s.sourceProposalId)
          throw new ContractError("stale");
      }
      return { state, file, head };
    } catch (error) {
      if (s?.status === "ready") this.revokeGrants(state.id, true);
      throw error;
    }
  }
  private decide(
    c: Approval,
    caller: Caller,
    evidence: string,
    recording: () => void,
  ): WorkbenchResult {
    const { state, file, head } = this.approvalContext(c);
    if (
      this.o.workflows
        .activeRuns()
        .runs.some(
          (run) => run.phase !== "research" && state.runs.includes(run.id),
        )
    )
      throw new ContractError("conflict");
    const epoch = this.o.owner.lease.registration.epoch;
    const design =
      state.designSubmission?.status === "ready"
        ? state.designSubmission
        : undefined;
    // A terminal can change the file while the executor performs its own
    // preflight. Check the same certificate at the grant/consent write, too.
    const assertDesignContext = () => {
      if (!design) return;
      try {
        if (
          !design.source ||
          !design.fileSeal ||
          design.fileSeal !==
            this.o.conversations.records.designLeafSeal(
              state.id,
              design.commandId,
              design.leaf,
              design.source,
              this.resultPins.get(state.id) ?? this.designPins.get(state.id),
              "fresh",
            )
        )
          throw new ContractError("stale");
      } catch (error) {
        this.revokeGrants(state.id, true);
        throw error;
      }
    };
    const deadline = design?.grantExpiresAt;
    if (deadline !== undefined && deadline <= Date.now()) {
      // A later backward clock adjustment cannot revive a refused grant.
      this.revokeGrants(state.id);
      throw new ContractError("expired-grant");
    }
    // If the executor rejects this exact binding, a fresh prepare cannot
    // make it current again, even in another tab with no local history.
    const invalidate = () => {
      if (!design) return;
      recording();
      this.save(
        {
          ...state,
          revision: state.revision + 1,
          designSubmission: { ...design, grantExpiresAt: 0 },
        },
        file,
      );
      this.revokeGrants(state.id);
    };
    if (c.kind === "cadence-prepare") {
      const now = Date.now();
      for (const [id, g] of this.grants)
        if (
          g.expiresAt <= now &&
          !this.o.workflows.hasGrant(g.nativeGrant, g.proposalId, g.digest, now)
        )
          this.grants.delete(id);
      let prepared: WorkbenchResult;
      try {
        prepared = this.o.workflows.command(
          c.commandId,
          epoch,
          {
            action: "prepare",
            proposalId: c.proposalId,
            digest: c.digest,
          },
          design
            ? {
                designGrantDeadline: deadline ?? null,
                beforeAdmission: assertDesignContext,
              }
            : undefined,
        );
      } catch (error) {
        if (design) this.revokeGrants(state.id, true);
        if (error instanceof ContractError && error.code === "stale")
          invalidate();
        throw error;
      }
      if (prepared.kind !== "workflow" || prepared.response.type !== "grant")
        throw new ContractError("unavailable");
      const g = prepared.response,
        grant = randomUUID();
      if (
        deadline !== undefined &&
        !this.hasDesignGrant(state.id, c.revision, c.proposalId, deadline)
      ) {
        // The previous grants must still be current after prepare's checks.
        this.o.workflows.discardGrant(g.grant);
        throw new ContractError("expired-grant");
      }
      const expiresAt = g.expiresAt;
      if (design && deadline === undefined) {
        // The click still approves its displayed revision. Record only the
        // validity ceiling before returning the grant, never its token.
        recording();
        this.save(
          {
            ...state,
            designSubmission: { ...design, grantExpiresAt: expiresAt },
          },
          file,
        );
      }
      this.grants.set(grant, {
        caller: canonicalJson(caller),
        revision: c.revision,
        conversationId: c.conversationId,
        proposalId: c.proposalId,
        digest: c.digest,
        expiresAt,
        nativeGrant: g.grant,
        design: !!design,
        head,
      });
      return {
        kind: "cadence-grant",
        commandId: c.commandId,
        grant,
        expiresAt,
        revision: c.revision,
        proposal: g.proposal,
      };
    }
    // An unrelated token or caller is never evidence against a valid grant.
    // Consent is consumed only on admission below.
    const grant = this.grants.get(c.grant);
    if (
      !grant ||
      grant.caller !== canonicalJson(caller) ||
      grant.revision !== c.revision ||
      grant.conversationId !== c.conversationId ||
      grant.proposalId !== c.proposalId ||
      grant.digest !== c.digest ||
      grant.head !== head
    )
      throw new ContractError("expired-grant");
    if (!design && grant.expiresAt < Date.now()) {
      this.grants.delete(c.grant);
      this.o.workflows.discardGrant(grant.nativeGrant);
      throw new ContractError("expired-grant");
    }
    // Record consent only after the executor finishes its readonly admission
    // checks. A refused attempt must not consume grants or leave evidence that
    // would turn a known refusal into a permanently uncertain browser attempt.
    const beforeAdmission = () => {
      assertDesignContext();
      // Readonly executor checks can outlast the design deadline.
      if (
        design &&
        !this.o.workflows.hasGrant(
          grant.nativeGrant,
          c.proposalId,
          c.digest,
          Date.now(),
        )
      )
        throw new ContractError("expired-grant");
      recording();
      this.grants.delete(c.grant);
      try {
        this.o.coordination.files.create(
          evidence,
          canonicalJson(
            {
              commandId: c.commandId,
              conversationId: state.id,
              revision: c.revision,
              ...(design && state.design
                ? {
                    choices: {
                      id: state.design.id,
                      revision: state.design.revision,
                      answersDigest: hash(canonicalJson(state.design.answers)),
                      leaf: head,
                      source: design.source,
                    },
                  }
                : {}),
              proposalId: c.proposalId,
              digest: c.digest,
              caller,
              epoch,
              at: Date.now(),
            },
            EVIDENCE_BYTES,
          ),
          EVIDENCE_BYTES,
        );
      } catch (e) {
        this.o.owner.quarantine();
        throw e;
      }
    };
    // Admission and the record update are one synchronous step: a parallel tab
    // observes the new revision and cannot admit the same proposal again.
    let result: WorkbenchResult;
    try {
      result = this.o.workflows.command(
        c.commandId,
        epoch,
        {
          action: "execute",
          proposalId: c.proposalId,
          digest: c.digest,
          grant: grant.nativeGrant,
        },
        { beforeAdmission },
      );
    } catch (error) {
      // A failed executor preflight cannot vouch for continued session or
      // model identity. Drop live design grants even for an I/O refusal.
      if (design) this.revokeGrants(state.id, true);
      // A definite refusal keeps the displayed proposal and links no run.
      if (this.o.owner.state !== "idle" || this.exists(c.commandId))
        this.attach(state.id, c.commandId, true);
      else if (
        error instanceof ContractError &&
        (error.code === "stale" || error.code === "expired-grant")
      )
        invalidate();
      throw error;
    }
    const {
      design: _retired,
      designSubmission: _consumed,
      ...withoutDesign
    } = state;
    this.save(
      {
        ...withoutDesign,
        revision: state.revision + 1,
        proposal: null,
        runs: [...state.runs, c.commandId],
      },
      file,
    );
    return result;
  }
}
