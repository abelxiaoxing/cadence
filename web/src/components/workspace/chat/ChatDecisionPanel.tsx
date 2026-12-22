/** Inline Cadence decision views (DesignCard and submitted DesignLine). */
import { useCallback, useMemo, useState } from "react";
import { useT } from "../../../i18n/locale";
import { DesignCard, DesignLine, type DesignReview } from "../DesignCard";
import type { useChatWorkflow } from "./use-chat-workflow";

export function useChatDecisionViews({
  draftKey,
  hidden,
  parked,
  wf,
  designStatus,
  designFailed,
}: {
  draftKey: string;
  hidden: boolean;
  parked: boolean;
  wf: ReturnType<typeof useChatWorkflow>;
  designStatus?: string;
  designFailed: boolean;
}) {
  const { t } = useT();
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

  const review =
    reviewDesign?.version === designVersion ? reviewDesign.view : undefined;

  const designCard = wf.activeDesign && (
    <DesignCard
      key={wf.activeDesign.id}
      foldKey={`${draftKey}:design:${wf.activeDesign.id}`}
      draft={wf.activeDesign}
      review={review}
      onReview={changeReview}
      disabled={wf.designDisabled || hidden}
      suspended={parked}
      readOnly={wf.historicalBranch}
      onEdit={wf.editDesign}
      requestStatus={!wf.activeDesign.submitted ? designStatus : undefined}
      requestFailed={!wf.activeDesign.submitted && designFailed}
    />
  );

  const archivedNotice = !parked && wf.archivedProposal && (
    <p role="note" className="panel-hint">
      {t(
        "An earlier pre-upgrade plan ({goal}) is archived read-only and will not run automatically.",
        { goal: wf.archivedProposal.plan.goal },
      )}
    </p>
  );

  const panel = (
    <>
      {archivedNotice}
      {designCard}
    </>
  );

  const designLine = useMemo(
    () =>
      wf.activeDesign?.submitted ? (
        <DesignLine
          draft={wf.activeDesign}
          active={!hidden && !parked}
          onOpen={() => changeReview("open")}
        />
      ) : undefined,
    [wf.activeDesign, hidden, changeReview, parked],
  );

  return { panel, designLine };
}
