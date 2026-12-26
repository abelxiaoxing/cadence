import { Suspense, useState } from "react";
import type { WorkflowStep } from "../../../../../src/service/contracts/workflow.ts";
import { LazyDiffView } from "../../../app/lazy-views";
import { useT } from "../../../i18n/locale";
import { SectionBoundary } from "../../../layout/SectionBoundary";
import { workflowAgentLabel } from "../../../navigation/workflow-assignments";

export interface PatchObservation {
  step: WorkflowStep;
  added: number;
  removed: number;
  partial: boolean;
}

/** A current working-tree diff cannot be attributed to a historical run.
 * Count only lines in observed unified hunks, not file headers or notices. */
export function recordedPatch(
  step: WorkflowStep,
): PatchObservation | undefined {
  if (step.kind !== "git" && step.kind !== "check") return;
  const { text } = step;
  if (!text.startsWith("diff --git ") && !/^--- [^\n]+\n\+\+\+ /.test(text))
    return;
  let added = 0;
  let removed = 0;
  let before = 0;
  let after = 0;
  const lines = text.split(/\r?\n/);
  if (text.endsWith("\n")) lines.pop();
  for (const line of lines) {
    if (before === 0 && after === 0) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!hunk) continue;
      before = Number(hunk[1] ?? 1);
      after = Number(hunk[2] ?? 1);
    } else if (line.startsWith("+") && after) {
      after--;
      added++;
    } else if (line.startsWith("-") && before) {
      before--;
      removed++;
    } else if ((line === "" || line.startsWith(" ")) && before && after) {
      before--;
      after--;
    } else if (!line.startsWith("\\")) break;
  }
  if (!added && !removed) return;
  return {
    step,
    added,
    removed,
    partial: step.truncated || !!(before || after),
  };
}

export function RecordedPatch({ patch }: { patch: PatchObservation }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const { step, added, removed, partial } = patch;
  return (
    <div className="git-patch">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        {workflowAgentLabel(step.id)}
        <span className="patch-add">+{added}</span>
        <span className="patch-remove">−{removed}</span>
      </button>
      {partial && <p>{t("Only part of this diff is shown.")}</p>}
      {open && (
        <SectionBoundary area="preview" resetKey={step.id}>
          <Suspense fallback={<p role="status">{t("Reading…")}</p>}>
            <LazyDiffView text={step.text} />
          </Suspense>
        </SectionBoundary>
      )}
    </div>
  );
}
