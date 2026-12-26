import { memo, useState } from "react";
import type { WorkflowRun } from "../../../../../src/service/contracts/workflow.ts";
import { useT } from "../../../i18n/locale";
import { WorkflowStepSummary } from "../WorkflowEvidence";
import { formatElapsed } from "./workflow-helpers";

const PREVIEW = 4;

/** The current page only. Archive navigation and step bodies belong to WorkflowRecord. */
export const RunTimeline = memo(function RunTimeline({
  run,
}: {
  run: WorkflowRun;
}) {
  const { t } = useT();
  const [all, setAll] = useState(false);
  const { steps } = run;
  if (!steps.length) return null;
  const start = all ? 0 : Math.max(0, steps.length - PREVIEW);
  return (
    <section className="run-timeline" aria-label={t("Execution timeline")}>
      <header>
        <h4 className="workflow-line-heading">{t("Execution timeline")}</h4>
        {steps.length > PREVIEW && (
          <button
            type="button"
            className="ghost"
            aria-expanded={all}
            onClick={() => setAll(!all)}
          >
            {all
              ? t("Show latest steps")
              : t("Show {count} earlier steps", { count: start })}
          </button>
        )}
      </header>
      {!!run.stepsBefore && <small>{t("Showing steps on this page.")}</small>}
      <ol start={(run.stepsBefore ?? 0) + start + 1}>
        {(start ? steps.slice(start) : steps).map((step) => {
          const from = step.timing?.startedAt;
          const to = step.timing?.settledAt;
          return (
            <li
              key={step.id}
              className={step.expectedRed ? "baseline" : step.status}
            >
              <WorkflowStepSummary run={run} step={step} />
              {from != null && to != null && to >= from && (
                <time>{formatElapsed(Math.round((to - from) / 1000), t)}</time>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
});
