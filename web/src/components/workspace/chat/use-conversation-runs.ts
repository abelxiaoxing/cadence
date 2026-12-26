/** Pure readonly workflow-run window observation and
 * AgentDock group aggregation for an open conversation. */
import { useEffect, useMemo, useState } from "react";
import type { CadenceConversation } from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import type { useConversation } from "../../../client/use-conversation";
import { useWorkflowRuns } from "../../../client/use-workflow-runs";
import { dockGroups } from "../../../navigation/workflow-assignments";
import type { ConversationAgents } from "../AgentDock";
import {
  nextRunWindow,
  RUN_WINDOW,
  research,
  workflowLive,
  workflowStartedAt,
} from "../workflow/workflow-helpers";

export function useConversationRuns({
  reader,
  runReader,
  id,
  available,
  observed,
  cadenceKnown,
  activeWorkflowIds,
  conversation,
  state,
  onAgents,
}: {
  reader: Pick<ServiceClient, "workbenchRead">;
  runReader?: Pick<ServiceClient, "workbenchRead">;
  id: string;
  available: boolean;
  observed: boolean;
  cadenceKnown: boolean;
  activeWorkflowIds: readonly string[];
  conversation: ReturnType<typeof useConversation>;
  state?: CadenceConversation;
  onAgents?(observation: ConversationAgents): void;
}) {
  const { turns, earlier } = conversation;

  // Workflows of this session: the browser's and those the terminal started.
  const runs = useMemo(
    () => [...new Set([...conversation.runs, ...(state?.runs ?? [])])],
    [conversation.runs, state?.runs],
  );
  // Each workflow is one line after the turn it started in. Each list's newest
  // are read first; older ones only once the turns shown could hold them.
  const [windows, setWindows] = useState({
    terminal: RUN_WINDOW,
    browser: RUN_WINDOW,
  });
  // The active roster and the durable conversation links advance separately.
  // Keep verifying the visible panel even if neither source names it for a frame.
  const [disclosed, setDisclosed] = useState<readonly string[]>();
  const watched = useMemo(
    () => [
      ...new Set([
        ...activeWorkflowIds,
        ...(disclosed ?? []),
        ...conversation.runs.slice(-windows.terminal),
        ...(state?.runs ?? []).slice(-windows.browser),
      ]),
    ],
    [activeWorkflowIds, disclosed, conversation.runs, state?.runs, windows],
  );
  const flows = useWorkflowRuns(
    runReader ?? reader,
    id,
    available ? watched : [],
  );

  // Share one verified observation with the dock; copied terminal entries
  // are not ownership, and the dock need not read these runs a second time.
  const agentsUnavailable =
    !available ||
    !observed ||
    !!conversation.error ||
    !cadenceKnown ||
    !!flows.error ||
    flows.incomplete;
  useEffect(() => {
    if (!onAgents) return;
    const recent = runs.filter((runId) => flows.runs.has(runId)).slice(-4);
    onAgents({
      groups: dockGroups([...activeWorkflowIds, ...recent], flows.runs),
      unavailable: agentsUnavailable,
    });
  }, [runs, activeWorkflowIds, flows.runs, agentsUnavailable, onAgents]);

  const liveWorkflow = useMemo(
    () => [...flows.runs.values()].some(workflowLive),
    [flows.runs],
  );
  const activeImplementation = useMemo(
    () =>
      [...flows.runs.values()].some(
        (run) => run.phase !== "research" && workflowLive(run),
      ),
    [flows.runs],
  );

  const firstAt = useMemo(
    () => turns.find((turn) => turn.header.at > 0)?.header.at,
    [turns],
  );
  const browserRuns = state?.runs;
  useEffect(() => {
    if (!available) return;
    setWindows((current) => {
      const terminal = nextRunWindow(
        conversation.runs,
        current.terminal,
        flows.runs,
        flows.unreadable,
        firstAt,
        !earlier,
      );
      const browser = nextRunWindow(
        browserRuns ?? [],
        current.browser,
        flows.runs,
        flows.unreadable,
        firstAt,
        !earlier,
      );
      return terminal === current.terminal && browser === current.browser
        ? current
        : { terminal, browser };
    });
  }, [
    available,
    conversation.runs,
    browserRuns,
    flows.runs,
    flows.unreadable,
    firstAt,
    earlier,
  ]);

  const latestSettledDeliveryId = useMemo(() => {
    let latestId: string | undefined;
    let latestAt = -1;
    for (const run of flows.runs.values()) {
      if (research(run) || workflowLive(run)) continue;
      const at = workflowStartedAt(run) ?? 0;
      if (latestId === undefined || at > latestAt) {
        latestId = run.id;
        latestAt = at;
      }
    }
    return latestId;
  }, [flows.runs]);

  return {
    runs,
    flows,
    liveWorkflow,
    activeImplementation,
    latestSettledDeliveryId,
    failedRunsCount: flows.failed?.size ?? 0,
    setDisclosed,
  };
}
