/** Pure eligibility, reading-key, hint, and authorization-snapshot derivations
 * extracted from `use-plan-approval.ts` so they remain React-free and directly
 * unit-testable. */
import type { ConversationContext } from "../../../../../src/service/contracts/models.ts";
import type {
  CadenceConversation,
  ChatSummary,
} from "../../../../../src/service/contracts/workbench.ts";
import {
  isArchivedPlan,
  type WorkflowProposal,
} from "../../../../../src/service/contracts/workflow.ts";
import type { ModelSelector } from "../../../../../src/service-contract.ts";
import type { SendAnchor } from "../../../client/conversation-anchor";
import type { MessageKey } from "../../../i18n/locale";

export interface LocalPlanSend {
  readonly turn: string;
  readonly epoch: string;
  readonly allocation?: AbortSignal;
  readonly design: boolean;
  readonly accepted: boolean;
  readonly prior?: string;
  readonly page: number;
}

export function planReadingKey(input: {
  id: string;
  head?: string | null;
  proposal?: WorkflowProposal | null;
  inlineProposal?: WorkflowProposal;
  pinned: boolean;
}): string | undefined {
  if (!input.proposal) return undefined;
  return JSON.stringify([
    input.id,
    input.head,
    input.proposal.id,
    input.proposal.digest,
    !!input.inlineProposal,
    input.pinned,
  ]);
}

export function isPlanFromSend(input: {
  local?: LocalPlanSend;
  state?: CadenceConversation;
  proposal?: WorkflowProposal | null;
  inlineProposal?: WorkflowProposal;
  page: number;
  allocation?: AbortSignal;
  epoch?: string;
  commands: readonly string[];
  currentChat: boolean;
  running: boolean;
  summary?: ChatSummary;
}): boolean {
  const { local, state } = input;
  return (
    !!local &&
    local.turn === state?.head &&
    local.prior !== input.proposal?.id &&
    local.page === input.page &&
    local.allocation === input.allocation &&
    !input.allocation?.aborted &&
    local.epoch === input.epoch &&
    (local.accepted || input.commands.includes(local.turn)) &&
    input.currentChat &&
    (!input.running || input.summary?.live?.commandId === local.turn) &&
    (!state?.design || (!!input.inlineProposal && local.design))
  );
}

export function canAutoOpenPlan(input: {
  proposal?: WorkflowProposal | null;
  latest: boolean;
  unreadable: boolean;
  workflowError?: string;
  anchor: SendAnchor | null;
  attaching: boolean;
  pinned: boolean;
  fromSend: boolean;
  localDesign?: boolean;
  composing: boolean;
}): boolean {
  return (
    !!input.proposal &&
    !input.proposal.revalidatedFrom &&
    !isArchivedPlan(input.proposal.plan) &&
    input.latest &&
    !input.unreadable &&
    !input.workflowError &&
    !input.anchor &&
    !input.attaching &&
    !input.pinned &&
    input.fromSend &&
    (!!input.localDesign || !input.composing)
  );
}

export function resolvePlanApprovalHintKey(input: {
  historicalBranch: boolean;
  revalidating: boolean;
  validationPending: boolean;
  modelPending: boolean;
  summaryStatus?: ChatSummary["status"];
  actionsReady: boolean;
  cadenceKnown: boolean;
  running: boolean;
  approving: string;
  canSend: boolean;
}): MessageKey | undefined {
  if (input.historicalBranch)
    return "Show the latest path before acting on the current plan.";
  if (input.revalidating)
    return "Validating the plan; nothing is approved yet.";
  if (input.validationPending) return "Reading the validated plan…";
  if (input.modelPending)
    return "Validate the plan with this model before approving it.";
  if (input.summaryStatus === "unknown")
    return "The latest turn's outcome is unknown; approval waits until it is confirmed.";
  if (!input.actionsReady)
    return "Read the current execution state before approving this plan.";
  if (!input.cadenceKnown) return "Cadence state unavailable";
  if (input.running)
    return "Wait for the current reply before approving this plan.";
  if (input.approving) return "Confirming plan approval…";
  if (!input.canSend)
    return "Read the current conversation context before approving this plan.";
  return undefined;
}

export function buildPlanFactsSnapshot(input: {
  workspaceId: string;
  id: string;
  state?: CadenceConversation;
  proposal?: WorkflowProposal | null;
  leaf: string | null;
  summary?: ChatSummary;
  pinned: boolean;
  anchor: SendAnchor | null;
  attaching: boolean;
  context?: ConversationContext;
  draftModel: ModelSelector | null;
  catalogVersion?: unknown;
  approvalAction: "approve" | "validate" | "restore" | "readonly";
  sendGeneration: number;
  decision: number;
  page: number;
  version?: number;
  epoch?: string;
  viewerEpoch?: string;
  planApprovable: boolean;
  cadenceKnown: boolean;
  actionsReady: boolean;
  hasWorkflowError: boolean;
  hasConversationError: boolean;
  activeImplementation: boolean;
  hasInlineProposal: boolean;
  currentChat: boolean;
  modelError?: string;
  catalogSelected?: unknown;
  submission?: CadenceConversation["designSubmission"];
}): string {
  return JSON.stringify([
    input.workspaceId,
    input.id,
    input.state?.revision ?? null,
    input.state?.head ?? null,
    input.proposal?.id ?? null,
    input.proposal?.digest ?? null,
    input.proposal?.observation ?? null,
    input.proposal?.epoch ?? null,
    input.proposal?.model ?? null,
    input.proposal?.cwd ?? null,
    input.proposal?.checkoutRoot ?? null,
    input.leaf,
    input.summary?.leaf ?? null,
    input.pinned,
    input.anchor ?? null,
    input.attaching,
    input.context ?? null,
    input.draftModel,
    input.catalogVersion ?? null,
    input.approvalAction,
    input.sendGeneration,
    input.decision,
    input.page,
    input.version ?? null,
    input.epoch ?? null,
    input.viewerEpoch ?? null,
    input.planApprovable,
    input.cadenceKnown,
    input.actionsReady,
    input.hasWorkflowError,
    input.hasConversationError,
    input.activeImplementation,
    input.hasInlineProposal,
    input.currentChat,
    input.summary?.status,
    input.modelError ?? null,
    input.catalogSelected ?? null,
    input.state?.design?.id,
    input.state?.design?.revision,
    input.proposal?.roleModels,
    input.proposal?.delivery,
    input.submission ? { ...input.submission, grantExpiresAt: null } : null,
  ]);
}

export function buildPlanIntentSnapshot(input: {
  workspaceId: string;
  id: string;
  leaf: string | null;
  pinned: boolean;
  anchor: SendAnchor | null;
  attaching: boolean;
  hidden: boolean;
  page: number;
  cwd?: string;
  draftModel: ModelSelector | null;
}): string {
  return JSON.stringify([
    input.workspaceId,
    input.id,
    input.leaf,
    input.pinned,
    input.anchor,
    input.attaching,
    input.hidden,
    input.page,
    input.cwd,
    input.draftModel,
  ]);
}
