/** Workflow run observation and design card state for an open conversation. */
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type { ConversationContext } from "../../../../../src/service/contracts/models.ts";
import type {
  CadenceConversation,
  ChatSummary,
} from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import type { SendAnchor } from "../../../client/conversation-anchor";
import type { ReadAttachment } from "../../../client/conversation-reader";
import type { useConversation } from "../../../client/use-conversation";
import type { useWorkbench } from "../../../client/use-workbench";
import { pageHidden } from "../../../client/visibility";
import type { ConversationAgents } from "../AgentDock";
import type { ViewerTicket } from "./types";
import { useConversationRuns } from "./use-conversation-runs";
import { type DesignRequest, useDesignSession } from "./use-design-session";

export type { DesignRequest };

export function useChatWorkflow({
  client,
  reader,
  runReader,
  id,
  workspaceId,
  available,
  actionsReady,
  hidden,
  viewer,
  activeWorkflowIds,
  conversation,
  attachment,
  observed,
  summary,
  running,
  context,
  workflowRefresh,
  workflowError,
  planRead,
  state,
  latestState,
  setEditedState,
  cadenceKnown,
  anchor,
  attaching,
  busy,
  setBusy,
  clearError,
  canSend,
  alive,
  sendGeneration,
  renderedBranch,
  onAgents,
}: {
  client: ServiceClient;
  reader: Pick<ServiceClient, "workbenchRead">;
  runReader?: Pick<ServiceClient, "workbenchRead">;
  id: string;
  workspaceId: string;
  available: boolean;
  actionsReady: boolean;
  hidden: boolean;
  viewer?: ViewerTicket;
  activeWorkflowIds: readonly string[];
  conversation: ReturnType<typeof useConversation>;
  attachment?: ReadAttachment | null;
  observed: boolean;
  summary?: ChatSummary;
  running: boolean;
  context?: ConversationContext;
  workflowRefresh(): void;
  workflowError?: string;
  planRead?: Pick<ReturnType<typeof useWorkbench>, "value">;
  state?: CadenceConversation;
  latestState: RefObject<CadenceConversation | undefined>;
  setEditedState: Dispatch<SetStateAction<CadenceConversation | undefined>>;
  cadenceKnown: boolean;
  anchor: SendAnchor | null;
  attaching: boolean;
  busy: boolean;
  setBusy: Dispatch<SetStateAction<boolean>>;
  clearError(): void;
  canSend: boolean;
  alive: RefObject<boolean>;
  sendGeneration: RefObject<number>;
  renderedBranch: AbortSignal;
  onAgents?(observation: ConversationAgents): void;
}) {
  const { pinned } = conversation;
  const decisionBusy = useRef(false);

  const historicalBranch =
    pinned && (!summary || conversation.leaf !== summary.leaf);
  const archivedProposal =
    state?.id === id && state.enabled ? state.archivedProposal : undefined;

  const [page, setPage] = useState(0);
  const [, noticeRetirement] = useReducer((n: number) => n + 1, 0);
  const allocation = viewer?.allocation;
  useLayoutEffect(() => {
    const changed = () => setPage((n) => n + 1);
    globalThis.document?.addEventListener?.("visibilitychange", changed);
    globalThis.window?.addEventListener?.("offline", changed);
    globalThis.window?.addEventListener?.("online", changed);
    allocation?.addEventListener("abort", noticeRetirement);
    return () => {
      globalThis.document?.removeEventListener?.("visibilitychange", changed);
      globalThis.window?.removeEventListener?.("offline", changed);
      globalThis.window?.removeEventListener?.("online", changed);
      allocation?.removeEventListener("abort", noticeRetirement);
    };
  }, [allocation]);

  const polled =
    planRead?.value?.kind === "cadence-conversation"
      ? planRead.value.state
      : undefined;
  const latest =
    available &&
    !hidden &&
    !pageHidden() &&
    globalThis.navigator?.onLine !== false &&
    !historicalBranch;
  const location = useMemo(
    () => ({ workspaceId, id, latest, page }),
    [workspaceId, id, latest, page],
  );
  const unreadable = !!(
    conversation.error ||
    polled?.notice ||
    (polled && polled.id !== id) ||
    state?.notice ||
    (summary && summary.id !== id) ||
    summary?.status === "unknown" ||
    (!summary && conversation.attempt?.status === "unknown")
  );
  const epoch = attachment?.epoch ?? viewer?.epoch;
  const version = attachment?.attachmentVersion;
  const retired = allocation?.aborted === true;
  const view = useMemo(
    () => ({
      location,
      reader,
      allocation,
      epoch,
      version,
      retired,
      unreadable,
    }),
    [location, reader, allocation, epoch, version, retired, unreadable],
  );

  const runObservation = useConversationRuns({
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
  });

  const design = useDesignSession({
    client,
    id,
    viewer,
    allocation,
    view,
    latest,
    unreadable,
    historicalBranch,
    conversation,
    context,
    state,
    latestState,
    setEditedState,
    actionsReady,
    canSend,
    cadenceKnown,
    running,
    busy,
    setBusy,
    clearError,
    anchor,
    attaching,
    activeImplementation: runObservation.activeImplementation,
    alive,
    sendGeneration,
    renderedBranch,
    decisionBusy,
    workflowRefresh,
  });

  const modeUnavailable = !cadenceKnown && !!workflowError;

  return {
    retire: design.retire,
    runs: runObservation.runs,
    flows: runObservation.flows,
    liveWorkflow: runObservation.liveWorkflow,
    activeImplementation: runObservation.activeImplementation,
    placed: runObservation.placed,
    latestSettledDeliveryId: runObservation.latestSettledDeliveryId,
    failedRunsCount: runObservation.failedRunsCount,
    archivedProposal,
    historicalBranch,
    activeDesign: design.activeDesign,
    designDisabled: design.designDisabled,
    designRequest: design.designRequest,
    designSlot: design.designSlot,
    editDesign: design.editDesign,
    modeUnavailable,
  };
}
