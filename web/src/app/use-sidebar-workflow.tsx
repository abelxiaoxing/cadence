import { useCallback, useMemo, useState } from "react";
import type { WorkflowCardProps } from "../components/workspace/workflow/WorkflowCard";
import { SectionBoundary } from "../layout/SectionBoundary";
import { LazyWorkflowCard } from "./lazy-views";

/** The sidebar selects one run independently of the active chat. Keep its
 * element stable across unrelated chat activity and inspector updates. */
export function useSidebarWorkflow({
  signInRequired,
  client,
  reader,
  viewer,
  workbenchStream,
  canCancelWorkflow,
  canRecoverWorkflow,
  onOpenAgent,
}: Omit<WorkflowCardProps, "id" | "embedded" | "onChanged"> & {
  signInRequired: boolean;
}) {
  const [selectedWorkflow, setSelected] = useState<string>();
  const onSelectWorkflow = useCallback((run: { id: string }) => {
    setSelected((id) => (id === run.id ? undefined : run.id));
  }, []);
  const close = useCallback(() => setSelected(undefined), []);
  const workflowDetails = useMemo(
    () =>
      selectedWorkflow &&
      !signInRequired && (
        <SectionBoundary
          area="workflow"
          resetKey={selectedWorkflow}
          onEscape={close}
        >
          <LazyWorkflowCard
            client={client}
            reader={reader}
            viewer={viewer}
            id={selectedWorkflow}
            workbenchStream={workbenchStream}
            canCancelWorkflow={canCancelWorkflow}
            canRecoverWorkflow={canRecoverWorkflow}
            onOpenAgent={onOpenAgent}
          />
        </SectionBoundary>
      ),
    [
      selectedWorkflow,
      signInRequired,
      client,
      reader,
      viewer,
      workbenchStream,
      canCancelWorkflow,
      canRecoverWorkflow,
      onOpenAgent,
      close,
    ],
  );
  return { selectedWorkflow, onSelectWorkflow, workflowDetails };
}
