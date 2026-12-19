/** Inline Cadence decision views (DesignCard, PlanCard, plan-toggle, and
 * submitted DesignLine) kept separate from transcript and Send orchestration. */
import { type RefObject, useCallback, useMemo, useRef, useState } from "react";
import { useT } from "../../../i18n/locale";
import { DesignCard, DesignLine, type DesignReview } from "../DesignCard";
import { PlanCard } from "../PlanCard";
import type { useChatWorkflow } from "./use-chat-workflow";

const submissionLabels = {
  waiting: "Waiting for your plan…",
  failed: "The plan request failed.",
  canceled: "The plan request was stopped.",
  "no-plan": "This reply did not produce a plan.",
  unknown: "The plan request outcome is unknown. Nothing is being retried.",
} as const;

export function useChatDecisionViews({
  draftKey,
  hidden,
  parked,
  wf,
  designStatus,
  designFailed,
  textarea,
  onDiscussText,
}: {
  draftKey: string;
  hidden: boolean;
  parked: boolean;
  wf: ReturnType<typeof useChatWorkflow>;
  designStatus?: string;
  designFailed: boolean;
  textarea: RefObject<HTMLTextAreaElement | null>;
  onDiscussText?(text: string): void;
}) {
  const { t } = useT();
  // Both Review buttons expand the choices. Reading the same revision again
  // preserves a deliberate fold, without returning to the plan.
  const [reviewDesign, setReviewDesign] = useState<{
    version: string;
    view: DesignReview;
  }>();
  const designVersion = `${wf.activeDesign?.id}:${wf.activeDesign?.revision}`;
  const changeReview = useCallback(
    (view: DesignReview | "closed") =>
      setReviewDesign(
        view === "closed" ? undefined : { version: designVersion, view },
      ),
    [designVersion],
  );

  const submission = wf.submission?.status;
  const waiting = submission === "waiting";
  const review =
    reviewDesign?.version === designVersion ? reviewDesign.view : undefined;
  const choices = !!wf.activeDesign && (!wf.activeDesign.submitted || !!review);
  const showProposal =
    !parked && !choices && !waiting && !wf.approving && !!wf.readableProposal;
  // An old DOM activation cannot start a decision from a folded or replaced
  // panel. Folding after an explicit click does not revoke that click.
  const buttonVisible = useRef(false);
  buttonVisible.current = showProposal && wf.planOpen && !hidden;
  const previousProposal =
    wf.proposal && wf.validation?.after.proposal?.id === wf.proposal.id
      ? wf.validation.before
      : undefined;
  const readOnlyDesign = !!wf.activeDesign && !wf.inlineProposal;
  const discuss = (text?: string) => {
    wf.closePlan();
    if (text) onDiscussText?.(text);
    textarea.current?.focus();
  };

  const planCard = showProposal && wf.planOpen && wf.readableProposal && (
    <div className="plan-panel" id={wf.planPanelId}>
      <PlanCard
        key={wf.readingRoot}
        onDiscuss={discuss}
        proposal={wf.readableProposal}
        designResult={!!wf.inlineProposal}
        canApprove={wf.canApproveNow}
        action={
          readOnlyDesign || wf.historicalBranch ? "readonly" : wf.approvalAction
        }
        canValidate={wf.canValidatePlan}
        validating={wf.revalidating}
        previous={previousProposal}
        approvalHint={
          !wf.proposal
            ? t("Previous design agreement. Read-only in this context.")
            : readOnlyDesign
              ? t("No verified plan for these choices on this path.")
              : wf.approvalHint
        }
        onValidate={() => {
          if (buttonVisible.current) return wf.validatePlan();
        }}
        onApprove={() => {
          if (buttonVisible.current) return wf.approve();
        }}
      />
    </div>
  );

  const designCard = wf.activeDesign && (
    <DesignCard
      key={wf.activeDesign.id}
      foldKey={`${draftKey}:design:${wf.activeDesign.id}`}
      draft={wf.activeDesign}
      review={review}
      onReview={changeReview}
      disabled={wf.designDisabled || hidden}
      suspended={parked || !!wf.approving}
      compact={!!wf.inlineProposal && !wf.planOpen && !review}
      readOnly={wf.historicalBranch}
      onEdit={wf.editDesign}
      requestStatus={
        !wf.activeDesign.submitted
          ? designStatus
          : submission && submission !== "ready"
            ? t(submissionLabels[submission])
            : review
              ? undefined
              : t("No verified plan for these choices on this path.")
      }
      requestFailed={
        wf.activeDesign.submitted ? submission === "failed" : designFailed
      }
    >
      {planCard || undefined}
    </DesignCard>
  );

  const panel = (
    <>
      {wf.approving ? (
        <p role="status" className="plan-pending">
          {t("Confirming plan approval…")}
        </p>
      ) : (
        showProposal &&
        wf.readableProposal && (
          <button
            type="button"
            className="plan-toggle"
            title={wf.readableProposal.plan.goal}
            aria-expanded={wf.planOpen}
            aria-controls={wf.planOpen ? wf.planPanelId : undefined}
            onClick={wf.togglePlan}
          >
            {t(wf.planOpen ? "Hide current plan" : "View current plan")}
          </button>
        )
      )}
      {designCard || planCard}
    </>
  );

  const designLine = useMemo(
    () =>
      wf.activeDesign?.submitted ? (
        <DesignLine
          draft={wf.activeDesign}
          active={!hidden && !parked && !wf.approving && !waiting}
          onOpen={() => changeReview("open")}
        />
      ) : undefined,
    [wf.activeDesign, hidden, changeReview, parked, wf.approving, waiting],
  );

  return { panel, designLine };
}
