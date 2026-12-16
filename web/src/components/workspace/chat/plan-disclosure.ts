/** Workspace-local presentation evidence. None of these values is an action ticket or a grant. */
import type { CadenceConversation } from "../../../../../src/service/contracts/workbench.ts";
export function submissionFor(state?: CadenceConversation) {
  const s = state?.designSubmission;
  return s &&
    state?.enabled &&
    !state.notice &&
    state.design?.submitted &&
    s.conversationId === state.id &&
    s.designId === state.design.id &&
    s.designRevision === state.design.revision &&
    s.commandId === state.head
    ? s
    : undefined;
}
export function designProposal(state?: CadenceConversation) {
  const s = submissionFor(state);
  const p = state?.proposal;
  return s?.status === "ready" &&
    s.source &&
    s.fileSeal &&
    p?.plan.outcomes?.length &&
    p.id === s.proposalId &&
    p.digest === s.digest &&
    (p.revalidatedFrom
      ? s.sourceProposalId !== p.id
      : s.sourceProposalId === p.id)
    ? p
    : undefined;
}
