import { useId, useState } from "react";
import { FiChevronDown } from "react-icons/fi";
import { LazyWorkflowCard } from "../../../app/lazy-views";
import { useT } from "../../../i18n/locale";
import { SectionBoundary } from "../../../layout/SectionBoundary";
import type { WorkflowCardProps } from "./WorkflowCard";

export type WorkflowRecordAccess = Omit<
  WorkflowCardProps,
  "id" | "embedded" | "onOpenAgent"
>;

/** Lazy disclosure for runtime configuration, role models, Git delivery
 * metadata, agreement text, and timing diagnostics without repeating steps. */
export function WorkflowRecord(props: Omit<WorkflowCardProps, "embedded">) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const panel = useId();
  return (
    <div className="workflow-record">
      <button
        type="button"
        className="ghost workflow-record-toggle"
        aria-expanded={open}
        aria-controls={open ? panel : undefined}
        onClick={() => setOpen(!open)}
      >
        <FiChevronDown aria-hidden="true" />
        {t("Runtime, models and agreement")}
      </button>
      {open && (
        <div id={panel}>
          <SectionBoundary
            area="agent"
            resetKey={props.id}
            onEscape={() => setOpen(false)}
            escapeLabel={t("Close")}
          >
            <LazyWorkflowCard {...props} embedded />
          </SectionBoundary>
        </div>
      )}
    </div>
  );
}
