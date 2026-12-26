/** Shared types and pure helpers for ChatWorkspace hooks and subcomponents. */
import type { RefObject } from "react";
import type { ConversationLocation } from "../../../../../src/service/contracts/models.ts";
import type {
  ChatCache,
  ChatSearchHit,
  ChatSearchRole,
} from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import type { ModelSelector } from "../../../../../src/service-contract.ts";
import type { ContextUsage } from "../../../client/context-usage";
import type { ConversationViewCache } from "../../../client/conversation-cache";
import {
  type ConversationView,
  unsettled,
} from "../../../client/conversation-reader";
import type { PrepareExecution } from "../../../client/conversation-send";
import type { FolderDraft } from "../../../client/folder-draft";
import type { PreviewModels } from "../../../client/model-preview";
import type {
  ObservationAccess,
  WorkbenchStreamClient,
} from "../../../client/observer";
import type { ModelAvailability } from "../../../client/use-model-catalog";
import type { ConversationAgents, WorkflowAgent } from "../AgentDock";
import type { BranchesView } from "../BranchesPanel";
import type { CanCancelWorkflow } from "../WorkflowPanel";
import type { SendPresentation } from "./send-lifecycle";

export const NO_ACTIVE_RUNS: readonly string[] = [];

/** Wait briefly before revealing passive reading placeholders so fast local
 * switches settle cleanly without a one-frame text flash. */
export const READING_GRACE_MS = 180;

/** Preserve the existing 80px intent boundary; content growth is not itself
 * permission to resume following a reader who scrolled up. */
export function followsLatest(
  el: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">,
): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
}

export function followLatest(
  el: Pick<HTMLElement, "scrollHeight" | "scrollTop"> | null,
  following: boolean,
): void {
  if (following && el) el.scrollTop = el.scrollHeight;
}

/** Epoch milliseconds for a currently observed live reply (0 when its start is
 * unrecorded). Neither an unreadable reply nor a settled one owns a timer. */
export type ReplyClock = number | "idle" | "unavailable";

export function observedReplyClock(
  view: ConversationView,
  id: string,
  awaitingReceipt = false,
): ReplyClock {
  const { summary, observation } = view;
  if (
    !observation ||
    view.error ||
    summary === undefined ||
    (!summary && view.attempt?.status === "unknown") ||
    (summary &&
      (summary.id !== id ||
        summary.status === "unknown" ||
        (summary.live && summary.live.epoch !== observation.epoch)))
  )
    return "unavailable";
  if (!unsettled(summary?.status))
    return awaitingReceipt ? "unavailable" : "idle";
  const latest = view.turns.at(-1);
  return latest &&
    latest.ordinal === view.count - 1 &&
    unsettled(latest.header.status)
    ? latest.header.at
    : 0;
}

/** What the open conversation tells the statusbar: observations only. */
export interface ConversationActivity {
  id: string;
  /** A healthy displayed target; null leaf follows latest, not a pinned tip. */
  selection?: { leaf: string | null; current(): boolean };
  /** Observed conversation title, when recorded. */
  title?: string;
  /** Turns on the branch shown. */
  turns: number;
  replyClock: ReplyClock;
  /** The workflow bar already shows elapsed time in this conversation. */
  workflowClock?: boolean;
  /** True while awaiting the initial head read within READING_GRACE_MS. */
  reading?: boolean;
  /** True while this conversation shows the centered new-conversation entry. */
  centerEntry?: boolean;
  /** True while this conversation is an untouched empty new conversation. */
  empty?: boolean;
  /** The branch's context size as of its last completed model response;
   * absent when the head read states none. */
  context?: ContextUsage;
  /** The whole session's input tokens by cache use; absent when the head
   * read states none. */
  cache?: ChatCache;
  /** Observed model for this conversation, used only as a brief visual placeholder across same-owner switches. */
  model?: ModelSelector;
  /** User decision currently waiting in this conversation (for tab title / optional notifications). */
  attention?: "design";
}

/** Captured by the rendered control, never looked up on the next viewer. */
export interface ViewerTicket {
  epoch?: string;
  allocation?: AbortSignal;
  attached(epoch: string): boolean;
  current(): boolean;
}

export type PrepareChat =
  | PrepareExecution
  | ((...args: Parameters<PrepareExecution>) => Promise<ViewerTicket>);

export interface ChatDiagnostics {
  context?: string;
  head?: string;
  prepareOnly: boolean;
  workflow?: string;
  runs?: string;
  retry(): void;
}

export function stored(key: string, fallback = "") {
  try {
    return sessionStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

/** A message of the tree to bring into view, and what to do once it is. */
export interface Target {
  id: string;
  then: "show" | "edit" | "continue";
  /** Its own branch was already asked for. */
  switched?: boolean;
}

export interface ChatActs {
  chooseBranch(leaf: string | null, first?: number): void;
  followSend(
    send: Pick<SendPresentation, "anchorTurn" | "view" | "follow">,
  ): void;
  show(id: string, then: Target["then"]): void;
  stepVersion(turnId: string, step: -1 | 1): void;
}

export type ChatActsRef = RefObject<ChatActs>;

export interface SearchRevealTarget {
  readonly ticket: number;
  readonly ordinal: number;
  readonly turnId: string;
  readonly role: ChatSearchRole;
  readonly stepId?: string;
  readonly toolName?: string;
  readonly query: string;
}

export interface PendingSearchJump {
  readonly conversationId: string;
  readonly hit: ChatSearchHit;
  readonly query: string;
  readonly ticket: number;
}

export interface ChatWorkspaceProps {
  client: ServiceClient;
  id: string;
  workspaceId: string;
  initialCwd?: string;
  initialLeaf?: string | null;
  /** Explicitly minted by clicking New conversation in this tab (never URL/history). */
  freshNew?: boolean;
  /** Incremented when an explicit New conversation click asks to focus the editor. */
  focusRequest?: number;
  /** Incremented by Command Palette to open the in-conversation search bar. */
  searchRequest?: number;
  /** Incremented by Command Palette to export the current branch as Markdown. */
  exportRequest?: number;
  /** Optional jump target from cross-conversation full-text search. */
  pendingSearchJump?: PendingSearchJump;
  onSearchJumpConsumed?(ticket: number): void;
  activitySelected?: boolean;
  onLocation?(location: ConversationLocation): void;
  onActivity?(activity: ConversationActivity): void;
  enabled: boolean;
  actionsReady?: boolean;
  viewer?: ViewerTicket;
  access?: ObservationAccess;
  runReader?: import("../../../client/workflow-observation").RunReader;
  readSelected?(): boolean;
  onDiagnostics?(diagnostics: ChatDiagnostics): void;
  prepareForSend?: PrepareChat;
  legacyWorkspaceId?: string;
  directoryNamespaces?: string[];
  available?: boolean;
  canInterrupt?: boolean;
  canCancelWorkflow?: CanCancelWorkflow;
  /** Kept mounted (draft, scroll, observations) while a subagent view covers it. */
  hidden?: boolean;
  /** Changes when something outside this view (a rename or archive from the
   * sidebar) may have changed the conversation's summary: read it again. */
  observe?: number;
  onOpenAgent?(agent: WorkflowAgent): void;
  /** Active IDs attributed by the owner's roster; retained IDs come from history. */
  activeWorkflowIds?: readonly string[];
  onAgents?(observation: ConversationAgents): void;
  /** The session tree and the ways to act on it, for the Branches tab. */
  onBranches?(view: BranchesView): void;
  /** Open the Branches tab. */
  onOpenBranches?(): void;
  /** Mobile compact shell presentation. */
  mobile?: boolean;
  /** Current working folder path for the centered mobile welcome picker. */
  workingFolder?: string;
  /** Known project folder paths for disambiguating duplicate folder names. */
  knownProjectPaths?: readonly string[];
  /** Open the working folder picker from the mobile welcome view. */
  onOpenFolder?(): void;
  /** Observed execution availability, independent of the readable history. */
  modelAvailability: ModelAvailability;
  previewModels?: PreviewModels;
  /** Purely visual placeholder from the same owner during a brief initial switch. */
  fallbackModel?: ModelSelector | null;
  /** Project-scoped readonly display LRU cache (never grants authority). */
  conversationCache?: ConversationViewCache;
  /** Optional owner WS event stream for 25fps live updates & polling backoff. */
  workbenchStream?: WorkbenchStreamClient;
  initialDraft?: FolderDraft;
  /** Retire the one-time entry handoff only after the target mounts. */
  onDraftApplied?(): void;
  /** An explicit model choice changed the owner configuration. */
  onModelChanged(): void;
  /** Refresh owner state after a user command, not after a transcript read. */
  onChanged(): void;
  /** Cadence's own favorite model keys (`provider/model`) for Scoped/All toggle. */
  favoriteModels?: readonly string[];
  onOpenModelSettings?(): void;
  reference?: string;
  onReferenceUsed(): void;
}
