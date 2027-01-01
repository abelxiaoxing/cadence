import { IMAGE_LIMITS, IMAGE_TYPES } from "../../image-content.ts";
import {
  decodeMessageRef,
  decodeModelActivity,
  decodeModelRetry,
  knowledgeFields,
  MAX_USER_INPUT_TEXT_CHARS,
  MESSAGE_PART_UNITS,
  type MessageRef,
  type ModelActivity,
  type ModelRetry,
  messageText,
} from "../../worker-public.ts";
/** Finite, authenticated workbench API. Ordinary chat is not task admission. */
import {
  bool,
  ContractError,
  canonicalJson,
  closed,
  decodeHash,
  decodeId,
  integer,
  list,
  nullable,
  oneOf,
  text,
} from "./core.ts";
import {
  type DesignAnswer,
  type DesignDraft,
  decodeDesign,
  designAnswers,
} from "./design.ts";
import { decodeModelSelector, type ModelSelector } from "./domain.ts";
import {
  AMENDMENT_DECISIONS,
  type AmendmentDecision,
  CIRCUIT_BREAKER_DECISIONS,
  type CircuitBreakerDecision,
  type CommandReceipt,
  decodeCommandReceipt,
  decodeEpicEntityId,
  decodeMilestoneId,
  decodeWorkflowAmendmentView,
  decodeWorkflowRevisionsView,
  decodeWorkflowWaveView,
  EPIC_MAX_WAVES,
  PAUSE_MODES,
  type PauseMode,
  type WorkflowAmendmentView,
  type WorkflowRevisionsView,
  type WorkflowWaveView,
} from "./epic.ts";
import {
  type ChoiceVersion,
  type ConversationContext,
  type ConversationLocation,
  decodeChoiceVersion,
  decodeConversationContext,
  decodeConversationLocation,
  decodeExecutionContext,
  decodeModelCatalog,
  decodeModelChoiceState,
  decodeRoleMap,
  decodeSessionId,
  type ExecutionContext,
  type ModelCatalog,
  type ModelChoiceState,
  type RoleMap,
  type WorkflowRole,
  workflowRoles,
} from "./models.ts";
import {
  decodeWorkflowCheck,
  decodeWorkflowProposal,
  decodeWorkflowRequest,
  decodeWorkflowResponse,
  decodeWorkflowRun,
  WORKFLOW_LIMITS,
  type WorkflowProposal,
  type WorkflowRequest,
  type WorkflowResponse,
  type WorkflowRun,
} from "./workflow.ts";

/** Response header on an authenticated workbench project observation. Separate
 * from the closed JSON body (owner status/epoch). An associated project may
 * request a session when running; association alone is not an attachment. */
export const PROJECT_ASSOCIATION_HEADER = "x-cadence-project-association";
export function decodeProjectAssociation(value: unknown) {
  // Older gateways do not report this fact. Missing evidence is neither a
  // successful attachment nor proof that an owner is independent.
  return value === null || value === undefined
    ? "unknown"
    : oneOf(value, ["associated", "unassociated"]);
}

export interface CadenceConversation {
  design?: DesignDraft;
  /** Read-only archived pre-upgrade proposal if present in an older state.json;
   * never executable and never written on new updates. */
  archivedProposal?: WorkflowProposal;
  id: string;
  revision: number;
  enabled: boolean;
  head: string | null;
  runs: string[];
  /** Active or paused delivery main-line run owned by this conversation
   * (persisted across restarts and long pauses beyond the 200-run history window). */
  activeDeliveryRunId?: string;
  /** Present only in a read projection of an unusable retained record: every
   * command for that conversation refuses; nothing is inferred or repaired.
   * Never persisted. */
  notice?: string;
}
export function decodeCadenceConversation(v: unknown): CadenceConversation {
  const degraded =
    v !== null && typeof v === "object" && Object.hasOwn(v, "notice");
  const hasKey = (key: string) =>
    v !== null && typeof v === "object" && Object.hasOwn(v, key);
  const o = closed(v, [
    "id",
    "revision",
    "enabled",
    "head",
    "runs",
    ...(hasKey("activeDeliveryRunId") ? ["activeDeliveryRunId"] : []),
    ...(degraded ? ["notice"] : []),
    ...(hasKey("design") ? ["design"] : []),
    ...(hasKey("archivedProposal") ? ["archivedProposal"] : []),
    // Historical pre-redesign fields remain readable without upgrading them
    // into execution authority; any pre-upgrade pending/retired proposal is
    // projected strictly as read-only archivedProposal.
    ...(hasKey("proposal") ? ["proposal"] : []),
    ...(hasKey("retainedDesign") ? ["retainedDesign"] : []),
    ...(hasKey("designSubmission") ? ["designSubmission"] : []),
    ...(hasKey("retiredProposal") ? ["retiredProposal"] : []),
  ]);
  const archived =
    o.archivedProposal !== undefined
      ? decodeWorkflowProposal(o.archivedProposal)
      : o.proposal != null
        ? decodeWorkflowProposal(o.proposal)
        : o.retiredProposal !== undefined
          ? decodeWorkflowProposal(o.retiredProposal)
          : undefined;
  const legacyPending = o.proposal != null || o.designSubmission !== undefined;
  const decodedDesign =
    o.design === undefined ? undefined : decodeDesign(o.design);
  const design =
    decodedDesign && legacyPending && decodedDesign.submitted
      ? (() => {
          const { next: _legacy, ...rest } = decodedDesign;
          return rest;
        })()
      : decodedDesign;
  const activeDeliveryRunId =
    o.activeDeliveryRunId === undefined
      ? undefined
      : decodeId(o.activeDeliveryRunId);
  return {
    id: decodeSessionId(o.id),
    revision: integer(o.revision, 0),
    enabled: bool(o.enabled),
    head: nullable(o.head, decodeId),
    runs: list(o.runs, 200, decodeId),
    ...(activeDeliveryRunId ? { activeDeliveryRunId } : {}),
    ...(design === undefined ? {} : { design }),
    ...(archived ? { archivedProposal: archived } : {}),
    ...(degraded ? { notice: text(o.notice, 1024, true) } : {}),
  };
}
export { decodeSessionId } from "./models.ts";
/** One entry of a Pi session (eight hex characters when Pi writes it). */
export function decodeEntryId(v: unknown): string {
  const s = text(v, 64, true);
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new ContractError("invalid");
  return s;
}
export interface WorkflowLink {
  runId: string;
  conversationId: string;
}
export type KnowledgeLookup =
  | { checkout: string[] }
  | { path: string; section?: string; match?: never }
  | { path: string; match: string; section?: never }
  | { investigation: string };
export function decodeKnowledgeLookup(v: unknown): KnowledgeLookup {
  if (Object.hasOwn(v ?? {}, "checkout")) {
    const { checkout } = closed(v, ["checkout"]);
    return { checkout: knowledgeFields.checkout(checkout) };
  }
  if (Object.hasOwn(v ?? {}, "investigation"))
    return {
      investigation: knowledgeFields.investigation(
        closed(v, ["investigation"]).investigation,
      ),
    };
  if (Object.hasOwn(v ?? {}, "match")) {
    const raw = closed(v, ["path", "match"]);
    return {
      path: knowledgeFields.path(raw.path),
      match: knowledgeFields.match(raw.match),
    };
  }
  const raw = closed(v, [
    "path",
    ...(Object.hasOwn(v ?? {}, "section") ? ["section"] : []),
  ]);
  return {
    path: knowledgeFields.path(raw.path),
    ...(raw.section === undefined
      ? {}
      : { section: knowledgeFields.section(raw.section) }),
  };
}
export const WORKSPACE_GIT_LIMITS = {
  files: 300,
  path: 4096, // UTF-8 bytes
  diff: 32 * 1024, // UTF-16 units per side
} as const;
export type WorkspaceGitDetailRequest =
  | { kind: "list" }
  | { kind: "diff"; path: string };
export type WorkspaceGitDetail =
  | {
      kind: "list";
      files: { path: string; status: string; from?: string }[];
      truncated: boolean;
    }
  | {
      kind: "diff";
      staged: string;
      unstaged: string;
      truncated: boolean;
      binary: boolean;
    };

/** Git reports slash-separated paths relative to the conversation directory. */
export function validWorkspaceGitPath(path: string): boolean {
  return (
    !/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) &&
    !/^[A-Za-z]:/.test(path) &&
    !/(?:^|\/)\.{0,2}(?:\/|$)/.test(path)
  );
}
function gitPath(v: unknown): string {
  const path = text(v, WORKSPACE_GIT_LIMITS.path);
  if (!validWorkspaceGitPath(path)) throw new ContractError("invalid");
  return path;
}
function gitDetailRequest(v: unknown): WorkspaceGitDetailRequest {
  const kind = Object.getOwnPropertyDescriptor(v ?? {}, "kind")?.value;
  if (kind === "list") {
    closed(v, ["kind"]);
    return { kind };
  }
  if (kind === "diff")
    return { kind, path: gitPath(closed(v, ["kind", "path"]).path) };
  throw new ContractError("invalid");
}
function gitPatch(v: unknown): string {
  const patch = text(v, 3 * WORKSPACE_GIT_LIMITS.diff);
  if (patch.length > WORKSPACE_GIT_LIMITS.diff)
    throw new ContractError("oversize");
  return patch;
}
function gitDetail(v: unknown): WorkspaceGitDetail {
  const kind = Object.getOwnPropertyDescriptor(v ?? {}, "kind")?.value;
  if (kind === "list") {
    const o = closed(v, ["kind", "files", "truncated"]);
    return {
      kind,
      files: list(o.files, WORKSPACE_GIT_LIMITS.files, (entry) => {
        const from = Object.hasOwn(entry ?? {}, "from");
        const file = closed(entry, [
          "path",
          "status",
          ...(from ? ["from"] : []),
        ]);
        const status = text(file.status, 2);
        if (status === ".." || !/^(?:[MTADRCU.]{2}|\?\?)$/.test(status))
          throw new ContractError("invalid");
        return {
          path: gitPath(file.path),
          status,
          ...(from ? { from: gitPath(file.from) } : {}),
        };
      }),
      truncated: bool(o.truncated),
    };
  }
  if (kind === "diff") {
    const o = closed(v, ["kind", "staged", "unstaged", "truncated", "binary"]);
    return {
      kind,
      staged: gitPatch(o.staged),
      unstaged: gitPatch(o.unstaged),
      truncated: bool(o.truncated),
      binary: bool(o.binary),
    };
  }
  throw new ContractError("invalid");
}

export type WorkbenchRead =
  | { kind: "project-knowledge"; source: KnowledgeLookup }
  | {
      kind: "conversation-image";
      live?: true;
      id: string;
      leaf: string | null;
      entry: string;
      index: number;
      offset: number;
    }
  | {
      kind:
        | "conversation-context"
        | "conversation-models"
        | "reload-conversation-models";
      location: ConversationLocation;
    }
  | { kind: "reload-models" }
  | { kind: "cadence-conversation"; id: string; leaf?: string | null }
  | { kind: "workflow-active" }
  | { kind: "workflow-role-settings" }
  | { kind: "workflow-history"; after: string | null; scan?: string }
  | {
      kind: "workflow-detail";
      id: string;
      stepId: string;
      page?: number;
      pageSize?: number;
    }
  | {
      kind: "workflow-agreement";
      id: string;
      revision?: number;
      page?: number;
    }
  | { kind: "workflow-wave"; id: string; milestoneId: string }
  | {
      kind: "workflow-revisions";
      id: string;
      page?: number;
      pageSize?: number;
    }
  | { kind: "workflow-amendment"; id: string }
  | { kind: "workflow-transcript"; id: string; stepId: string; page?: number }
  | { kind: "workflow"; id: string; before?: number }
  | { kind: "conversation-active" }
  | {
      kind: "conversations";
      after?: ChatCursor | null;
      /** Lists only archived conversations, which the history otherwise omits. */
      archived?: true;
    }
  | {
      kind: "conversation";
      id: string;
      /** The branch to read, by its last entry; null reads the session's current leaf. */
      leaf: string | null;
      /** The leaf read last: the reply says whether the branch still continues it. */
      known: string | null;
    }
  | {
      kind: "conversation-turn";
      id: string;
      leaf: string | null;
      ordinal: number;
      /** Exclusive end of the steps to list; null lists the latest ones. */
      before: number | null;
    }
  | {
      kind: "conversation-step";
      id: string;
      leaf: string | null;
      turnId: string;
      step: number;
      part: number;
    }
  | { kind: "conversation-tree"; id: string; leaf: string | null }
  | {
      kind: "conversation-text";
      id: string;
      commandId: string;
      sha256: string;
      offset: number;
    }
  | { kind: "files"; path: string; location?: ConversationLocation }
  | { kind: "file"; path: string; location?: ConversationLocation }
  | {
      /** One part of a file's exact bytes, for a download; `offset` is a
       * multiple of `FILE_PART_BYTES`. */
      kind: "file-part";
      path: string;
      offset: number;
      location?: ConversationLocation;
    }
  | { kind: "directories"; path: string }
  | {
      kind: "workspace-git";
      location?: ConversationLocation;
      detail?: WorkspaceGitDetailRequest;
    }
  | { kind: "projects" };
/** Bytes of one `file-part` reply: their base64 is 256KiB, so a part always
 * fits one read reply. */
export const FILE_PART_BYTES = 192 * 1024;
/** The largest file a download reads; a larger one is refused as oversize. */
export const FILE_DOWNLOAD_BYTES = 64 * 1024 * 1024;
/** The synthetic design-card submission has its own stable preview format. */
export const DESIGN_MESSAGE_BYTES = 16 * 1024;
/** Code points of a conversation name: as many as a listed title shows. */
export const CONVERSATION_NAME_CHARS = 100;
/** Messages one running reply takes besides its own, withdrawn ones included;
 * with that message they stay within a session's command index. */
export const RUN_INPUTS = 32;
/** Messages sent into one running reply that may be undelivered at a time. */
export const WAITING_INPUTS = 8;
/** Encoded bytes of a waiting message's text a conversation read states. */
export const PENDING_TEXT_BYTES = 256;
/** Encoded preview budget per undelivered message; longer text is read in parts. */
export const UNDELIVERED_TEXT_BYTES = 32 * 1024;
export type MessageCommand = Extract<
  WorkbenchCommand,
  { kind: "send" | "cadence-send" | "conversation-input" }
>;
export type ImageSend = Extract<
  WorkbenchCommand,
  { kind: "send" | "cadence-send" }
>;
export type WorkbenchCommand =
  | {
      kind: "text-upload";
      commandId: string;
      send: MessageCommand;
      offset: number;
      data: string;
    }
  | {
      kind: "image-upload";
      commandId: string;
      imageId: string;
      send: ImageSend;
      mimeType: string;
      size: number;
      offset: number;
      data: string;
    }
  | {
      kind: "conversation-model";
      commandId: string;
      location: ConversationLocation;
      expected: ChoiceVersion;
      choice: ModelSelector;
    }
  | {
      kind: "cadence-exit";
      location?: ConversationLocation;
      commandId: string;
      conversationId: string;
      head: string | null;
      revision: number;
    }
  | {
      kind: "restore-model";
      commandId: string;
      epoch: string;
      location?: ConversationLocation;
      expected?: ChoiceVersion;
      choice?: ModelSelector;
    }
  | {
      kind: "cadence-send";
      commandId: string;
      conversationId: string;
      head: string | null;
      text: string;
      textRef?: MessageRef;
      images?: string[];
      model: ChoiceVersion;
      revision: number;
      intent: "message" | "enter" | "exit" | "design";
    }
  | {
      kind: "cadence-mode";
      commandId: string;
      conversationId: string;
      enabled: boolean;
      expectedRevision: number;
    }
  | {
      kind: "cadence-design-publish";
      commandId: string;
      conversationId: string;
      expectedRevision: number;
      design: DesignDraft;
    }
  | {
      kind: "cadence-design-edit";
      commandId: string;
      conversationId: string;
      revision: number;
      designId: string;
      answers: DesignAnswer[];
      head?: string | null;
      submit?: boolean;
      revokeImageGrant?: boolean;
    }
  | {
      kind: "cadence-design-clear";
      commandId: string;
      conversationId: string;
      expectedRevision: number;
      designId: string;
      designRevision: number;
    }
  | {
      kind: "workflow-role-save";
      commandId: string;
      epoch: string;
      role: WorkflowRole;
      expected: ModelSelector | null;
      choice: ModelSelector | null;
    }
  | {
      kind: "cadence-preferences-save";
      commandId: string;
      epoch: string;
      defaultModel?: ModelSelector | null;
      favoriteModels?: string[];
      replaceCorrupt?: true;
    }
  | {
      kind: "reload-models";
      commandId: string;
      location?: ConversationLocation;
      refreshNetwork?: boolean;
    }
  | {
      kind: "workflow-role-change";
      commandId: string;
      epoch: string;
      role: WorkflowRole;
      runId: string;
      revision: number;
      confirmed: true;
      choice: ModelSelector | null;
    }
  | {
      kind: "workflow-cancel";
      commandId: string;
      epoch: string;
      runId: string;
      executionId?: string;
    }
  | {
      kind: "workflow-resume";
      commandId: string;
      epoch?: string;
      runId: string;
      breakerId: string;
      decision: CircuitBreakerDecision;
      note?: string;
      controlRevision?: number;
    }
  | {
      kind: "workflow-rollback";
      commandId: string;
      epoch?: string;
      runId: string;
      waveIndex: number;
      controlRevision?: number;
    }
  | {
      kind: "workflow-pause";
      commandId: string;
      epoch?: string;
      runId: string;
      mode: PauseMode;
      executionId?: string;
      controlRevision?: number;
    }
  | {
      kind: "workflow-breakpoints";
      commandId: string;
      epoch?: string;
      runId: string;
      breakpoints: string[];
      controlRevision?: number;
    }
  | {
      kind: "workflow-amend-decision";
      commandId: string;
      epoch?: string;
      runId: string;
      draftDigest: string;
      decision: AmendmentDecision;
      controlRevision?: number;
      note?: string;
    }
  | {
      kind: "workflow";
      commandId: string;
      epoch: string;
      request: WorkflowRequest;
      expectedRevision?: number;
      consumedDesign?: { id: string; revision: number };
      dismissedDesign?: { id: string; revision: number };
    }
  | {
      kind: "send";
      commandId: string;
      conversationId: string;
      head: string | null;
      text: string;
      textRef?: MessageRef;
      images?: string[];
      model: ChoiceVersion;
      /** Atomically exit Cadence mode when admitting this ordinary message. */
      exitRevision?: number;
    }
  | {
      /** A message for a reply that is running: `turnId` is that reply's
       * command, as `summary.live` names it. `steer` reaches the model at
       * Pi's next opportunity, after the tool calls in progress and before
       * its next request; `queue` is sent once the reply has ended normally.
       * It takes the reply's directory and model, and carries no images. */
      kind: "conversation-input";
      commandId: string;
      conversationId: string;
      turnId: string;
      epoch: string;
      mode: "steer" | "queue";
      text: string;
      textRef?: MessageRef;
    }
  | {
      /** Withdraws a `conversation-input` that still waits: `inputId` is its
       * command. One already handed to Pi or delivered refuses as `conflict`. */
      kind: "conversation-input-cancel";
      commandId: string;
      conversationId: string;
      turnId: string;
      epoch: string;
      inputId: string;
    }
  | {
      kind: "interrupt";
      commandId: string;
      conversationId: string;
      turnId: string;
      epoch: string;
    }
  | {
      kind: "conversation-rename";
      commandId: string;
      conversationId: string;
      /** One trimmed line, exactly as Pi will record it; empty clears the name,
       * so the title is the first message again. */
      name: string;
    }
  | {
      kind: "conversation-archive";
      commandId: string;
      conversationId: string;
      /** Whether the history list leaves this conversation out. */
      archived: boolean;
    }
  | { kind: "open-project"; commandId: string; path: string; epoch: string };
/** A workflow transcript retains its own lifecycle; only an ordinary Send
 * starts in preparation rather than queued. */
const workflowTurnStatuses = [
  "queued",
  "running",
  "completed",
  "failed",
  "canceled",
  "timeout",
  "unknown",
] as const;
export const CHAT_STATUSES = ["starting", ...workflowTurnStatuses] as const;
export type ChatStatus = (typeof CHAT_STATUSES)[number];
export const isLiveChatStatus = (status: ChatStatus) =>
  status === "starting" || status === "queued" || status === "running";
export interface ChatImage {
  live?: true;
  /** Pi entry ID, or the admitted command ID until Pi flushes its user entry. */
  entry: string;
  index: number;
  mimeType: string;
}
/** Rendering identity is independent of the step/part read coordinates. */
export interface ChatPresentation {
  renderId?: string;
  /** Version of the full redacted content, not its part count or execution state. */
  version?: string;
  state?:
    | "pending"
    | "streaming"
    | "running"
    | "completed"
    | "failed"
    | "canceled"
    | "unavailable";
  /** Observed tool execution time in milliseconds, when Pi recorded both ends. */
  durationMs?: number;
  /** Recorded command exit status, when a terminal or tool result states one. */
  exitCode?: number;
}
/** Last actual capture activity; sequence advances only on observed events. */
export interface ChatActivity {
  kind: "waiting" | "thinking" | "text" | "tool";
  sequence: number;
  name?: string;
}
export interface ChatItem extends ChatPresentation {
  images?: ChatImage[];
  id: string;
  /** `thinking` is a recorded readable block, or an explicit body-free
   * activity placeholder; its signature is never returned. */
  role: "user" | "assistant" | "tool" | "thinking";
  text: string;
  name: string;
  args: string;
  error: boolean;
}
export interface ChatTurn {
  execution?: ExecutionContext;
  request?: ModelActivity;
  /** Active model-request recovery only; never a persisted resumption command. */
  retry?: ModelRetry;
  id: string;
  epoch: string;
  status: (typeof workflowTurnStatuses)[number];
  items: ChatItem[];
  notice: string;
  /** Immutable full-transcript pages; items above are only the latest preview. */
  transcript?: { pages: number; omitted?: number; page?: number };
  /** Content kinds observed and not shown; never written into `notice`.
   * `thinking` in a conversation turn is thinking Pi stored unreadable
   * (redacted or without text), since readable thinking is an item; in a
   * workflow transcript it is thinking the capture did not retain.
   * `other` is a block of a type Cadence does not recognize. */
  omitted: { thinking: boolean; media: boolean; other: boolean };
}
/** One recorded item of a turn as listed. A listing never carries a tool's
 * arguments or output or a thinking block's text, and keeps at most
 * `STEP_TEXT_BYTES` of message text; the full item is read per step with
 * `conversation-step`, one part at a time. */
export interface ChatStep extends ChatPresentation {
  images?: ChatImage[];
  id: string;
  role: ChatItem["role"];
  /** User or assistant text, a prefix of it when `clipped`; empty for tools
   * and thinking. */
  text: string;
  clipped: boolean;
  name: string;
  /** What a tool acted on: a command's first line, else its pattern and path. */
  target: string;
  error: boolean;
  /** Stored parts that hold the full item; 0 when nothing more is recorded. */
  parts: number;
}
/** One turn of a conversation branch: a user message and what followed it. */
export interface ChatTurnHeader {
  /** Ordering of a browser run's tail across HTTP and WS, even after Pi
   * replaces its command id with an entry id. Absent on retained history. */
  capture?: { commandId: string; sequence: number };
  activity?: ChatActivity;
  request?: ModelActivity;
  execution?: ExecutionContext;
  retry?: ModelRetry;
  /** The user message's session entry id; a browser command id while Pi has not
   * written that message yet. */
  id: string;
  status: ChatStatus;
  notice: string;
  omitted: ChatTurn["omitted"];
  steps: number;
  /** Leading steps that can no longer change: all of them once settled. */
  stable: number;
  /** The turn's last session entry: a new branch can continue from it. */
  entry: string | null;
  /** The session entry the turn's user message continues, as Pi recorded it
   * (null: the session's root); the admitted message's own while Pi has not
   * written that message. A message sent with this head starts a branch
   * beside the turn. Absent from a service that predates it. */
  parent?: string | null;
  /** When the turn began (epoch ms), 0 when unrecorded. */
  at: number;
  /** Milliseconds from the user message to the first assistant output. */
  firstTokenMs?: number;
}
/** Context size as of the last completed model response on a branch: the
 * tokens that response reported for the model that gave it, without Pi's
 * estimate of what followed. `tokens` is null when a compaction came after
 * that response, so the size is unknown until the next one. */
export interface ChatContext {
  tokens: number | null;
  provider: string;
  model: string;
}
/** A session's input tokens by how the provider's prompt cache took them:
 * sent uncached, read from the cache and written to it. They are summed as
 * Pi's own session statistics sum them, over every usage record in the
 * session file, whichever branch it is on. */
export interface ChatCache {
  input: number;
  read: number;
  write: number;
  /** Summed reported cost in USD, when the provider reports prices. */
  costUsd?: number;
}
/** A browser message that left nothing in the session, shown after the branch
 * it was sent from: a refusal before any model call, a Cadence control reply,
 * or a message sent into a reply that ended before delivering it. */
export interface ChatAttempt {
  commandId: string;
  textRef?: MessageRef;
  text: string;
  status: ChatStatus;
  notice: string;
}
/** A message sent into a running reply that has not reached the model: shown
 * beside the reply, never as a turn. */
export interface ChatPending {
  commandId: string;
  mode: "steer" | "queue";
  /** At most `PENDING_TEXT_BYTES` of it, encoded. */
  text: string;
}
/** A user message in a session's tree, linked to the nearest earlier one. */
export interface ChatTreeNode {
  id: string;
  parent: string | null;
  text: string;
  at: number;
  /** The newest entry below this message: reading it shows this branch. */
  leaf: string;
  /** On the branch the read named. */
  current: boolean;
}
/** Nodes one `conversation-tree` read returns, newest kept when more exist. */
export const TREE_NODES = 1000;
/** Encoded bytes of message text a listed step keeps. */
export const STEP_TEXT_BYTES = 16 * 1024;
const TARGET_BYTES = 1024;
/** Steps one `conversation-turn` read lists: as many as always fit its reply
 * (512 KiB) at the encoded worst case of every field. */
export const STEP_READ = 24;
/** A string's prefix whose JSON encoding fits `bytes`, ending on a whole code point. */
export function clipText(value: string, bytes: number): string {
  const size = (s: string) =>
    new TextEncoder().encode(JSON.stringify(s)).length;
  if (value.length <= bytes && size(value) <= bytes) return value;
  let low = 0,
    high = Math.min(value.length, bytes);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (size(value.slice(0, mid)) <= bytes) low = mid;
    else high = mid - 1;
  }
  return /[\uD800-\uDBFF]/u.test(value.slice(low - 1, low))
    ? value.slice(0, low - 1)
    : value.slice(0, low);
}
/** What a tool acted on, from its recorded arguments: a command's first line,
 * else a pattern and path. Partial or unparsable arguments name nothing. */
export function toolTarget(args: string): string {
  let value: unknown;
  try {
    value = JSON.parse(args);
  } catch {
    return "";
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const field = (name: string) => {
    const v = Object.hasOwn(value, name)
      ? (value as Record<string, unknown>)[name]
      : undefined;
    return typeof v === "string" ? v.trim() : "";
  };
  const command = field("command");
  if (command) return command.split("\n", 1)[0];
  return [field("pattern"), field("path")].filter(Boolean).join("  ");
}
/** The listed form of an item; `more` says its text continues beyond `item.text`. */
export function chatStep(
  item: ChatItem,
  parts: number,
  more = false,
): ChatStep {
  const tool = item.role === "tool";
  // Read on demand: neither a tool's output nor thinking is in a listing.
  const lazy = tool || item.role === "thinking";
  const text = lazy ? "" : clipText(item.text, STEP_TEXT_BYTES);
  return {
    id: item.id,
    ...presentation(item),
    role: item.role,
    text,
    ...(item.images?.length ? { images: item.images } : {}),
    clipped: !lazy && (more || text !== item.text),
    name: item.name,
    target: tool ? clipText(toolTarget(item.args), TARGET_BYTES) : "",
    error: item.error,
    parts,
  };
}
export interface ChatCursor {
  id: string;
  updatedAt: number;
}
function decodeChatCursor(value: unknown): ChatCursor {
  const o = closed(value, ["id", "updatedAt"]);
  return { id: decodeSessionId(o.id), updatedAt: integer(o.updatedAt, 0) };
}
export interface ChatSummary {
  /** The Pi session id. */
  id: string;
  title: string;
  /** The session's current leaf entry; null before Pi has written any entry. */
  leaf: string | null;
  status: ChatStatus;
  updatedAt: number;
  /** Who created the session: the Pi terminal or the browser. */
  origin: "terminal" | "webui";
  cadence?: boolean;
  /** The browser reply in progress, which Stop interrupts. */
  live?: { commandId: string; epoch: string; startedAt?: number };
  /** Present only for a conversation the history list leaves out. */
  archived?: true;
}
export interface FileEntry {
  name: string;
  path: string;
  directory: boolean;
}
export type WorkbenchResult =
  | { kind: "text-upload"; commandId: string; offset: number }
  | { kind: "conversation-text"; data: string; next: number | null }
  | { kind: "image-upload"; commandId: string; imageId: string; offset: number }
  | {
      kind: "conversation-image";
      mimeType: string;
      data: string;
      next: number | null;
    }
  | { kind: "conversation-context"; context: ConversationContext }
  | { kind: "conversation-models"; catalog: ModelCatalog }
  | { kind: "models"; catalog: ModelCatalog }
  | { kind: "reloaded-models"; commandId: string; catalog: ModelCatalog }
  | { kind: "conversation-model"; commandId: string; choice: ModelChoiceState }
  | { kind: "workflow-history-progress"; after: string | null; scan: string }
  | {
      kind: "workflow-history";
      entries: { id: string; run: WorkflowRun | null }[];
      next: string | null;
    }
  | {
      kind: "workflow-transcript";
      runId: string;
      stepId: string;
      turn: ChatTurn | null;
    }
  | {
      kind: "workflow-wave";
      runId: string;
      wave: WorkflowWaveView;
    }
  | {
      kind: "workflow-revisions";
      runId: string;
      revisions: WorkflowRevisionsView;
    }
  | {
      kind: "workflow-amendment";
      runId: string;
      amendment: WorkflowAmendmentView;
    }
  | { kind: "cadence-conversation"; state: CadenceConversation }
  | {
      kind: "cadence-mode";
      commandId: string;
      state: CadenceConversation;
    }
  | {
      kind: "cadence-design-published";
      commandId: string;
      state: CadenceConversation;
    }
  | {
      kind: "cadence-design-edited";
      commandId: string;
      state: CadenceConversation;
    }
  | {
      kind: "cadence-design-cleared";
      commandId: string;
      state: CadenceConversation;
    }
  | {
      kind: "workflow-active";
      runs: WorkflowRun[];
      /** At most one link per listed run; set by the workbench composition. */
      links?: WorkflowLink[];
    }
  | {
      kind: "workflow";
      commandId: string | null;
      response: WorkflowResponse;
      receipt?: CommandReceipt;
    }
  | { kind: "conversation-active"; entries: ChatSummary[] }
  | { kind: "conversations"; entries: ChatSummary[]; next: ChatCursor | null }
  | {
      kind: "conversation";
      summary: ChatSummary | null;
      /** The branch read, by its last entry (null: nothing written yet). */
      leaf: string | null;
      /** False when the branch read no longer contains the requested `known` leaf. */
      continues: boolean;
      turns: number;
      /** Leaves in the whole session tree: more than one means branches. */
      branches: number;
      /** Workflows the terminal started in this session. */
      runs: string[];
      attempt: ChatAttempt | null;
      /** Accepted browser commands, not inferred from session entry changes. */
      commands?: string[];
      /** For the branch read, a live turn's written entries included. Absent
       * when no model response is within the reader's walk of the branch end,
       * or the service predates it. */
      context?: ChatContext;
      /** The whole session's input tokens by cache use. Absent when its file
       * records none, or the service predates it. */
      cache?: ChatCache;
      /** Messages sent into the reply in progress that have not been
       * delivered, oldest first; one Pi does not hold yet can be withdrawn.
       * Absent when there are none. */
      pending?: ChatPending[];
      /** Messages sent into the branch's last reply that ended without their
       * delivery, oldest first, each with its reason; nothing sends them
       * again. Shown, like `attempt`, until the branch moves on. Absent when
       * there are none. */
      undelivered?: ChatAttempt[];
    }
  | {
      kind: "conversation-tree";
      conversationId: string;
      nodes: ChatTreeNode[];
      truncated: boolean;
    }
  | {
      kind: "conversation-turn";
      conversationId: string;
      leaf: string | null;
      ordinal: number;
      turn: ChatTurnHeader;
      /** Index of the first listed step. */
      start: number;
      steps: ChatStep[];
    }
  | {
      kind: "conversation-step";
      conversationId: string;
      leaf: string | null;
      turnId: string;
      step: number;
      part: number;
      item: ChatItem;
    }
  | {
      kind: "files" | "directories";
      path: string;
      parent: string | null;
      entries: FileEntry[];
      limited: boolean;
    }
  | {
      kind: "workspace-git";
      available: boolean;
      branch: string | null;
      detached: boolean;
      dirty: number;
      untracked: number;
      ahead: number;
      behind: number;
      upstream?: string;
      detail?: WorkspaceGitDetail;
    }
  | {
      kind: "file";
      path: string;
      text: string;
      limited: boolean;
      page?: number;
      totalPages?: number;
    }
  | {
      kind: "file-part";
      path: string;
      /** The whole file's size and its identity as this part was read: parts
       * that disagree on either are not parts of one file. */
      size: number;
      version: string;
      /** Base64 of at most `FILE_PART_BYTES` bytes from the offset asked for. */
      data: string;
      /** Where the next part starts; null after the last one. */
      next: number | null;
    }
  | {
      kind: "workflow-role-settings";
      epoch: string;
      roles: RoleMap<ModelSelector>;
      defaultModel?: ModelSelector | null;
      favoriteModels?: string[];
    }
  | { kind: "projects"; entries: { path: string; current: boolean }[] }
  | { kind: "accepted"; commandId: string; choice?: ModelChoiceState }
  | { kind: "project"; commandId: string; path: string; link: string };
export interface WorkbenchPort {
  read(request: WorkbenchRead): WorkbenchResult | Promise<WorkbenchResult>;
  command(
    request: WorkbenchCommand,
    caller?: {
      attachmentId: string;
      authority: "browser" | "local";
      accessGeneration: number;
    },
  ): WorkbenchResult | Promise<WorkbenchResult>;
}
export function decodeWorkbenchRead(v: unknown): WorkbenchRead {
  const kind = Object.getOwnPropertyDescriptor(v ?? {}, "kind")?.value;
  switch (kind) {
    case "project-knowledge":
      return {
        kind,
        source: decodeKnowledgeLookup(closed(v, ["kind", "source"]).source),
      };
    case "conversation-context":
    case "conversation-models":
    case "reload-conversation-models": {
      const o = closed(v, ["kind", "location"]);
      return { kind, location: decodeConversationLocation(o.location) };
    }
    case "conversation-text": {
      const o = closed(v, ["kind", "id", "commandId", "sha256", "offset"]);
      return {
        kind,
        id: decodeSessionId(o.id),
        commandId: decodeId(o.commandId),
        sha256: decodeHash(o.sha256),
        offset: integer(o.offset, 0, 2 * MAX_USER_INPUT_TEXT_CHARS - 1),
      };
    }
    case "conversation-turn": {
      const o = closed(v, ["kind", "id", "leaf", "ordinal", "before"]);
      return {
        kind,
        id: decodeSessionId(o.id),
        leaf: nullable(o.leaf, decodeEntryId),
        ordinal: integer(o.ordinal, 0),
        before: nullable(o.before, (b) => integer(b, 0)),
      };
    }
    case "conversation-image": {
      const o = closed(v, [
        "kind",
        "id",
        "leaf",
        "entry",
        "index",
        "offset",
        ...(Object.hasOwn(v ?? {}, "live") ? ["live"] : []),
      ]);
      const offset = integer(o.offset, 0);
      if (
        offset % IMAGE_LIMITS.chunkChars ||
        (o.live !== undefined && o.live !== true)
      )
        throw new ContractError("invalid");
      return {
        kind,
        id: decodeSessionId(o.id),
        leaf: nullable(o.leaf, decodeEntryId),
        ...(o.live === undefined ? {} : { live: true as const }),
        entry: decodeEntryId(o.entry),
        index: integer(o.index, 0),
        offset,
      };
    }
    case "conversation-step": {
      const o = closed(v, ["kind", "id", "leaf", "turnId", "step", "part"]);
      return {
        kind,
        id: decodeSessionId(o.id),
        leaf: nullable(o.leaf, decodeEntryId),
        turnId: decodeEntryId(o.turnId),
        step: integer(o.step, 0),
        part: integer(o.part, 0),
      };
    }
    case "cadence-conversation": {
      const hasLeaf = Object.hasOwn(v as object, "leaf");
      const o = closed(v, ["kind", "id", ...(hasLeaf ? ["leaf"] : [])]);
      return {
        kind,
        id: decodeSessionId(o.id),
        ...(hasLeaf ? { leaf: nullable(o.leaf, decodeEntryId) } : {}),
      };
    }
    case "conversation-tree": {
      const o = closed(v, ["kind", "id", "leaf"]);
      return {
        kind,
        id: decodeSessionId(o.id),
        leaf: nullable(o.leaf, decodeEntryId),
      };
    }
    case "workflow-history": {
      const continued = Object.hasOwn(v as object, "scan");
      const o = closed(v, ["kind", "after", ...(continued ? ["scan"] : [])]);
      return {
        kind,
        after: nullable(o.after, decodeId),
        ...(continued ? { scan: decodeId(o.scan) } : {}),
      };
    }
    case "reload-models":
    case "workflow-role-settings":
    case "workflow-active":
      closed(v, ["kind"]);
      return { kind };
    case "workflow-transcript": {
      const paged = Object.hasOwn(v as object, "page");
      const o = closed(v, ["kind", "id", "stepId", ...(paged ? ["page"] : [])]);
      return {
        kind,
        id: decodeId(o.id),
        stepId: text(o.stepId, 160, true),
        ...(paged ? { page: integer(o.page, 1) } : {}),
      };
    }
    case "workflow-detail": {
      const hasPage = Object.hasOwn(v as object, "page");
      const hasPageSize = Object.hasOwn(v as object, "pageSize");
      const o = closed(v, [
        "kind",
        "id",
        "stepId",
        ...(hasPage ? ["page"] : []),
        ...(hasPageSize ? ["pageSize"] : []),
      ]);
      return {
        kind,
        id: decodeId(o.id),
        stepId: text(o.stepId, 160, true),
        ...(hasPage ? { page: integer(o.page, 1, 10_000) } : {}),
        ...(hasPageSize ? { pageSize: integer(o.pageSize, 256, 65536) } : {}),
      };
    }
    case "workflow-agreement": {
      const hasRevision = Object.hasOwn(v as object, "revision");
      const hasPage = Object.hasOwn(v as object, "page");
      const o = closed(v, [
        "kind",
        "id",
        ...(hasRevision ? ["revision"] : []),
        ...(hasPage ? ["page"] : []),
      ]);
      return {
        kind,
        id: decodeId(o.id),
        ...(hasRevision ? { revision: integer(o.revision, 1, 10_000) } : {}),
        ...(hasPage ? { page: integer(o.page, 1, 10_000) } : {}),
      };
    }
    case "workflow-wave": {
      const o = closed(v, ["kind", "id", "milestoneId"]);
      return {
        kind,
        id: decodeId(o.id),
        milestoneId: decodeMilestoneId(o.milestoneId),
      };
    }
    case "workflow-revisions": {
      const hasPage = Object.hasOwn(v as object, "page");
      const hasPageSize = Object.hasOwn(v as object, "pageSize");
      const o = closed(v, [
        "kind",
        "id",
        ...(hasPage ? ["page"] : []),
        ...(hasPageSize ? ["pageSize"] : []),
      ]);
      return {
        kind,
        id: decodeId(o.id),
        ...(hasPage ? { page: integer(o.page, 1, 10_000) } : {}),
        ...(hasPageSize ? { pageSize: integer(o.pageSize, 1, 64) } : {}),
      };
    }
    case "workflow-amendment": {
      const o = closed(v, ["kind", "id"]);
      return { kind, id: decodeId(o.id) };
    }
    case "workflow": {
      const o = closed(v, [
        "kind",
        "id",
        ...(Object.hasOwn(v ?? {}, "before") ? ["before"] : []),
      ]);
      return {
        kind,
        id: decodeId(o.id),
        ...(o.before === undefined ? {} : { before: integer(o.before, 1) }),
      };
    }
    case "conversations": {
      const after = Object.hasOwn(v as object, "after"),
        archived = Object.hasOwn(v as object, "archived");
      const o = closed(v, [
        "kind",
        ...(after ? ["after"] : []),
        ...(archived ? ["archived"] : []),
      ]);
      if (archived && o.archived !== true) throw new ContractError("invalid");
      return {
        kind,
        ...(after ? { after: nullable(o.after, decodeChatCursor) } : {}),
        ...(archived ? { archived: true as const } : {}),
      };
    }
    case "conversation-active":
    case "projects":
      closed(v, ["kind"]);
      return { kind };
    case "workspace-git": {
      const scoped = Object.hasOwn(v ?? {}, "location");
      const detailed = Object.hasOwn(v ?? {}, "detail");
      const o = closed(v, [
        "kind",
        ...(scoped ? ["location"] : []),
        ...(detailed ? ["detail"] : []),
      ]);
      return {
        kind,
        ...(scoped ? { location: decodeConversationLocation(o.location) } : {}),
        ...(detailed ? { detail: gitDetailRequest(o.detail) } : {}),
      };
    }
    case "conversation": {
      const o = closed(v, ["kind", "id", "leaf", "known"]);
      return {
        kind,
        id: decodeSessionId(o.id),
        leaf: nullable(o.leaf, decodeEntryId),
        known: nullable(o.known, decodeEntryId),
      };
    }
    case "file-part": {
      const scoped = Object.hasOwn(v ?? {}, "location");
      const o = closed(v, [
        "kind",
        "path",
        "offset",
        ...(scoped ? ["location"] : []),
      ]);
      const offset = integer(o.offset, 0);
      if (offset % FILE_PART_BYTES || offset >= FILE_DOWNLOAD_BYTES)
        throw new ContractError("invalid");
      return {
        kind,
        path: text(o.path, 4096),
        offset,
        ...(scoped ? { location: decodeConversationLocation(o.location) } : {}),
      };
    }
    default: {
      const scoped =
        (kind === "file" || kind === "files") &&
        Object.hasOwn(v ?? {}, "location");
      const o = closed(v, ["kind", "path", ...(scoped ? ["location"] : [])]);
      return {
        kind: oneOf(o.kind, ["files", "file", "directories"]),
        path: text(o.path, 4096),
        ...(scoped ? { location: decodeConversationLocation(o.location) } : {}),
      };
    }
  }
}
/** A name Pi records unchanged: one line, trimmed, without control
 * characters, at most `CONVERSATION_NAME_CHARS` code points. */
function decodeConversationName(v: unknown): string {
  const name = text(v, 4 * CONVERSATION_NAME_CHARS);
  if (name !== name.trim() || /\p{Cc}/u.test(name))
    throw new ContractError("invalid");
  if ([...name].length > CONVERSATION_NAME_CHARS)
    throw new ContractError("oversize");
  return name;
}
function messageFields(o: Record<string, unknown>, nonempty = false) {
  if (!Object.hasOwn(o, "textRef"))
    return { text: messageText(o.text, nonempty) };
  if (o.text !== "") throw new ContractError("invalid");
  return { text: "", textRef: decodeMessageRef(o.textRef) };
}
function partData(value: unknown) {
  const data = text(value, 3 * MESSAGE_PART_UNITS);
  if (!data.length || data.length > MESSAGE_PART_UNITS)
    throw new ContractError("invalid");
  return data;
}
export function decodeWorkbenchCommand(v: unknown): WorkbenchCommand {
  const kind = Object.getOwnPropertyDescriptor(v ?? {}, "kind")?.value;
  if (kind === "conversation-model") {
    const o = closed(v, [
      "kind",
      "commandId",
      "location",
      "expected",
      "choice",
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      location: decodeConversationLocation(o.location),
      expected: decodeChoiceVersion(o.expected),
      choice: decodeModelSelector(o.choice),
    };
  }
  if (kind === "cadence-preferences-save") {
    const o = closed(v, [
      "kind",
      "commandId",
      "epoch",
      ...(Object.hasOwn(v ?? {}, "defaultModel") ? ["defaultModel"] : []),
      ...(Object.hasOwn(v ?? {}, "favoriteModels") ? ["favoriteModels"] : []),
      ...(Object.hasOwn(v ?? {}, "replaceCorrupt") ? ["replaceCorrupt"] : []),
    ]);
    if (o.defaultModel === undefined && o.favoriteModels === undefined)
      throw new ContractError("invalid");
    return {
      kind,
      commandId: decodeId(o.commandId),
      epoch: decodeId(o.epoch),
      ...(o.defaultModel === undefined
        ? {}
        : { defaultModel: nullable(o.defaultModel, decodeModelSelector) }),
      ...(o.favoriteModels === undefined
        ? {}
        : {
            favoriteModels: [
              ...new Set(
                list(o.favoriteModels, 128, (entry) => {
                  const s = text(entry, 384, true);
                  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s) || !s.includes("/"))
                    throw new ContractError("invalid");
                  return s;
                }),
              ),
            ],
          }),
      ...(o.replaceCorrupt === undefined
        ? {}
        : o.replaceCorrupt === true
          ? { replaceCorrupt: true as const }
          : (() => {
              throw new ContractError("invalid");
            })()),
    };
  }
  if (kind === "reload-models") {
    const o = closed(v, [
      "kind",
      "commandId",
      ...(Object.hasOwn(v ?? {}, "location") ? ["location"] : []),
      ...(Object.hasOwn(v ?? {}, "refreshNetwork") ? ["refreshNetwork"] : []),
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      ...(o.location === undefined
        ? {}
        : { location: decodeConversationLocation(o.location) }),
      ...(o.refreshNetwork === undefined
        ? {}
        : { refreshNetwork: bool(o.refreshNetwork) }),
    };
  }
  if (kind === "workflow-role-save" || kind === "workflow-role-change") {
    const o = closed(v, [
      "kind",
      "commandId",
      "epoch",
      "role",
      "choice",
      ...(kind === "workflow-role-save"
        ? ["expected"]
        : ["runId", "revision", "confirmed"]),
    ]);
    const common = {
      commandId: decodeId(o.commandId),
      epoch: decodeId(o.epoch),
      role: oneOf(o.role, workflowRoles),
      choice: nullable(o.choice, decodeModelSelector),
    };
    if (kind === "workflow-role-save")
      return {
        ...common,
        kind,
        expected: nullable(o.expected, decodeModelSelector),
      };
    if (o.confirmed !== true) throw new ContractError("forbidden");
    return {
      ...common,
      kind,
      runId: decodeId(o.runId),
      revision: integer(o.revision, 0),
      confirmed: true,
    };
  }
  if (kind === "workflow-resume") {
    const hasEpoch = Object.hasOwn(v ?? {}, "epoch");
    const hasNote = Object.hasOwn(v ?? {}, "note");
    const hasControlRev = Object.hasOwn(v ?? {}, "controlRevision");
    const o = closed(v, [
      "kind",
      "commandId",
      "runId",
      "breakerId",
      "decision",
      ...(hasEpoch ? ["epoch"] : []),
      ...(hasNote ? ["note"] : []),
      ...(hasControlRev ? ["controlRevision"] : []),
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      ...(hasEpoch ? { epoch: decodeId(o.epoch) } : {}),
      runId: decodeId(o.runId),
      breakerId: decodeEpicEntityId(o.breakerId),
      decision: oneOf(o.decision, CIRCUIT_BREAKER_DECISIONS),
      ...(hasNote ? { note: text(o.note, 2048) } : {}),
      ...(hasControlRev
        ? { controlRevision: integer(o.controlRevision, 0, 100_000_000) }
        : {}),
    };
  }
  if (kind === "workflow-rollback") {
    const hasEpoch = Object.hasOwn(v ?? {}, "epoch");
    const hasControlRev = Object.hasOwn(v ?? {}, "controlRevision");
    const o = closed(v, [
      "kind",
      "commandId",
      "runId",
      "waveIndex",
      ...(hasEpoch ? ["epoch"] : []),
      ...(hasControlRev ? ["controlRevision"] : []),
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      ...(hasEpoch ? { epoch: decodeId(o.epoch) } : {}),
      runId: decodeId(o.runId),
      waveIndex: integer(o.waveIndex, 0, 1024),
      ...(hasControlRev
        ? { controlRevision: integer(o.controlRevision, 0, 100_000_000) }
        : {}),
    };
  }
  if (kind === "workflow-pause") {
    const o = closed(v, [
      "kind",
      "commandId",
      "runId",
      "mode",
      ...["epoch", "executionId", "controlRevision"].filter((k) =>
        Object.hasOwn(v ?? {}, k),
      ),
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      ...(o.epoch === undefined ? {} : { epoch: decodeId(o.epoch) }),
      runId: decodeId(o.runId),
      mode: oneOf(o.mode, PAUSE_MODES),
      ...(o.executionId === undefined
        ? {}
        : { executionId: decodeId(o.executionId) }),
      ...(o.controlRevision === undefined
        ? {}
        : { controlRevision: integer(o.controlRevision, 0, 100_000_000) }),
    };
  }
  if (kind === "workflow-breakpoints") {
    const o = closed(v, [
      "kind",
      "commandId",
      "runId",
      "breakpoints",
      ...["epoch", "controlRevision"].filter((k) => Object.hasOwn(v ?? {}, k)),
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      ...(o.epoch === undefined ? {} : { epoch: decodeId(o.epoch) }),
      runId: decodeId(o.runId),
      breakpoints: list(o.breakpoints, EPIC_MAX_WAVES, decodeMilestoneId),
      ...(o.controlRevision === undefined
        ? {}
        : { controlRevision: integer(o.controlRevision, 0, 100_000_000) }),
    };
  }
  if (kind === "workflow-amend-decision") {
    const o = closed(v, [
      "kind",
      "commandId",
      "runId",
      "draftDigest",
      "decision",
      ...["epoch", "controlRevision", "note"].filter((k) =>
        Object.hasOwn(v ?? {}, k),
      ),
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      ...(o.epoch === undefined ? {} : { epoch: decodeId(o.epoch) }),
      runId: decodeId(o.runId),
      draftDigest: decodeHash(o.draftDigest),
      decision: oneOf(o.decision, AMENDMENT_DECISIONS),
      ...(o.controlRevision === undefined
        ? {}
        : { controlRevision: integer(o.controlRevision, 0, 100_000_000) }),
      ...(o.note === undefined ? {} : { note: text(o.note, 2048) }),
    };
  }
  if (kind === "restore-model" || kind === "workflow-cancel") {
    const o = closed(
      v,
      kind === "restore-model"
        ? [
            "kind",
            "commandId",
            "epoch",
            ...(Object.hasOwn(v ?? {}, "location") ? ["location"] : []),
            ...(Object.hasOwn(v ?? {}, "expected") ||
            Object.hasOwn(v ?? {}, "choice")
              ? ["expected", "choice"]
              : []),
          ]
        : [
            "kind",
            "commandId",
            "epoch",
            "runId",
            ...(Object.hasOwn(v ?? {}, "executionId") ? ["executionId"] : []),
          ],
    );
    if (
      (o.expected !== undefined || o.choice !== undefined) &&
      o.location === undefined
    )
      throw new ContractError("invalid");
    const restored =
      Object.hasOwn(v ?? {}, "expected") || Object.hasOwn(v ?? {}, "choice");
    const base = { commandId: decodeId(o.commandId), epoch: decodeId(o.epoch) };
    return kind === "restore-model"
      ? {
          kind,
          ...base,
          ...(o.location === undefined
            ? {}
            : { location: decodeConversationLocation(o.location) }),
          ...(restored
            ? {
                expected: decodeChoiceVersion(o.expected),
                choice: decodeModelSelector(o.choice),
              }
            : {}),
        }
      : {
          kind,
          ...base,
          runId: decodeId(o.runId),
          ...(o.executionId === undefined
            ? {}
            : { executionId: decodeId(o.executionId) }),
        };
  }
  if (kind === "cadence-exit") {
    const o = closed(v, [
      "kind",
      "commandId",
      "conversationId",
      "head",
      "revision",
      ...(Object.hasOwn(v ?? {}, "location") ? ["location"] : []),
    ]);
    return {
      kind,
      ...(o.location === undefined
        ? {}
        : { location: decodeConversationLocation(o.location) }),
      commandId: decodeId(o.commandId),
      conversationId: decodeSessionId(o.conversationId),
      head: nullable(o.head, decodeEntryId),
      revision: integer(o.revision, 0),
    };
  }
  if (kind === "text-upload") {
    const o = closed(v, ["kind", "commandId", "send", "offset", "data"]);
    const nested = Object.getOwnPropertyDescriptor(o.send ?? {}, "kind")?.value;
    if (
      nested !== "send" &&
      nested !== "cadence-send" &&
      nested !== "conversation-input"
    )
      throw new ContractError("invalid");
    const send = decodeWorkbenchCommand(o.send);
    if (
      (send.kind !== "send" &&
        send.kind !== "cadence-send" &&
        send.kind !== "conversation-input") ||
      !send.textRef ||
      (send.kind !== "conversation-input" && send.images) ||
      (send.kind === "cadence-send" && send.intent === "exit")
    )
      throw new ContractError("invalid");
    return {
      kind,
      commandId: decodeId(o.commandId),
      send,
      offset: integer(o.offset, 0, 2 * MAX_USER_INPUT_TEXT_CHARS - 1),
      data: partData(o.data),
    };
  }
  if (kind === "image-upload") {
    const o = closed(v, [
      "kind",
      "commandId",
      "imageId",
      "send",
      "mimeType",
      "size",
      "offset",
      "data",
    ]);
    if (
      !["send", "cadence-send"].includes(
        Object.getOwnPropertyDescriptor(o.send ?? {}, "kind")?.value,
      )
    )
      throw new ContractError("invalid");
    const send = decodeWorkbenchCommand(o.send);
    if (
      (send.kind !== "send" && send.kind !== "cadence-send") ||
      send.images?.length ||
      (send.kind === "cadence-send" && send.intent === "exit")
    )
      throw new ContractError("invalid");
    return {
      kind,
      commandId: decodeId(o.commandId),
      imageId: decodeId(o.imageId),
      send,
      mimeType: oneOf(o.mimeType, IMAGE_TYPES),
      size: integer(o.size, 1),
      offset: integer(o.offset, 0),
      data: text(o.data, IMAGE_LIMITS.chunkChars, true),
    };
  }
  if (kind === "cadence-send") {
    const o = closed(v, [
      "kind",
      "commandId",
      "conversationId",
      "head",
      "text",
      ...(Object.hasOwn(v ?? {}, "textRef") ? ["textRef"] : []),
      ...(Object.hasOwn(v ?? {}, "images") ? ["images"] : []),
      "model",
      "revision",
      "intent",
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      conversationId: decodeSessionId(o.conversationId),
      head: nullable(o.head, decodeEntryId),
      ...messageFields(o),
      ...(o.images === undefined
        ? {}
        : { images: list(o.images, Number.MAX_SAFE_INTEGER, decodeId) }),
      model: decodeChoiceVersion(o.model),
      revision: integer(o.revision, 0),
      intent: oneOf(o.intent, ["message", "enter", "exit", "design"]),
    };
  }
  if (kind === "cadence-mode") {
    const o = closed(v, [
      "kind",
      "commandId",
      "conversationId",
      "enabled",
      "expectedRevision",
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      conversationId: decodeSessionId(o.conversationId),
      enabled: bool(o.enabled),
      expectedRevision: integer(o.expectedRevision, 0),
    };
  }
  if (kind === "cadence-design-publish") {
    const o = closed(v, [
      "kind",
      "commandId",
      "conversationId",
      "expectedRevision",
      "design",
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      conversationId: decodeSessionId(o.conversationId),
      expectedRevision: integer(o.expectedRevision, 0),
      design: decodeDesign(o.design),
    };
  }
  if (kind === "cadence-design-edit") {
    const hasHead =
      v !== null && typeof v === "object" && Object.hasOwn(v, "head");
    const hasSubmit =
      v !== null && typeof v === "object" && Object.hasOwn(v, "submit");
    const hasRevokeImageGrant =
      v !== null &&
      typeof v === "object" &&
      Object.hasOwn(v, "revokeImageGrant");
    const o = closed(v, [
      "kind",
      "commandId",
      "conversationId",
      "revision",
      "designId",
      "answers",
      ...(hasHead ? ["head"] : []),
      ...(hasSubmit ? ["submit"] : []),
      ...(hasRevokeImageGrant ? ["revokeImageGrant"] : []),
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      conversationId: decodeSessionId(o.conversationId),
      revision: integer(o.revision, 0),
      designId: decodeId(o.designId),
      answers: designAnswers(o.answers),
      ...(hasHead ? { head: nullable(o.head, decodeEntryId) } : {}),
      ...(hasSubmit ? { submit: bool(o.submit) } : {}),
      ...(hasRevokeImageGrant
        ? { revokeImageGrant: bool(o.revokeImageGrant) }
        : {}),
    };
  }
  if (kind === "cadence-design-clear") {
    const o = closed(v, [
      "kind",
      "commandId",
      "conversationId",
      "expectedRevision",
      "designId",
      "designRevision",
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      conversationId: decodeSessionId(o.conversationId),
      expectedRevision: integer(o.expectedRevision, 0),
      designId: decodeId(o.designId),
      designRevision: integer(o.designRevision, 1),
    };
  }
  if (kind === "workflow") {
    const hasExpectedRevision = Object.hasOwn(v ?? {}, "expectedRevision");
    const hasConsumedDesign = Object.hasOwn(v ?? {}, "consumedDesign");
    const hasDismissedDesign = Object.hasOwn(v ?? {}, "dismissedDesign");
    const o = closed(v, [
      "kind",
      "commandId",
      "epoch",
      "request",
      ...(hasExpectedRevision ? ["expectedRevision"] : []),
      ...(hasConsumedDesign ? ["consumedDesign"] : []),
      ...(hasDismissedDesign ? ["dismissedDesign"] : []),
    ]);
    let consumedDesign: { id: string; revision: number } | undefined;
    if (hasConsumedDesign) {
      const cd = closed(o.consumedDesign, ["id", "revision"]);
      consumedDesign = {
        id: decodeId(cd.id),
        revision: integer(cd.revision, 1),
      };
    }
    let dismissedDesign: { id: string; revision: number } | undefined;
    if (hasDismissedDesign) {
      const dd = closed(o.dismissedDesign, ["id", "revision"]);
      dismissedDesign = {
        id: decodeId(dd.id),
        revision: integer(dd.revision, 1),
      };
    }
    return {
      kind,
      commandId: decodeId(o.commandId),
      epoch: decodeId(o.epoch),
      request: decodeWorkflowRequest(o.request),
      ...(hasExpectedRevision
        ? { expectedRevision: integer(o.expectedRevision, 0) }
        : {}),
      ...(consumedDesign ? { consumedDesign } : {}),
      ...(dismissedDesign ? { dismissedDesign } : {}),
    };
  }

  if (kind === "send") {
    const o = closed(v, [
      "kind",
      "commandId",
      "conversationId",
      "head",
      "text",
      ...(Object.hasOwn(v ?? {}, "textRef") ? ["textRef"] : []),
      ...(Object.hasOwn(v ?? {}, "images") ? ["images"] : []),
      "model",
      ...(Object.hasOwn(v ?? {}, "exitRevision") ? ["exitRevision"] : []),
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      conversationId: decodeSessionId(o.conversationId),
      head: nullable(o.head, decodeEntryId),
      ...messageFields(o),
      ...(o.images === undefined
        ? {}
        : { images: list(o.images, Number.MAX_SAFE_INTEGER, decodeId) }),
      model: decodeChoiceVersion(o.model),
      ...(o.exitRevision === undefined
        ? {}
        : { exitRevision: integer(o.exitRevision, 0) }),
    };
  }
  if (
    kind === "interrupt" ||
    kind === "conversation-input" ||
    kind === "conversation-input-cancel"
  ) {
    const o = closed(v, [
      "kind",
      "commandId",
      "conversationId",
      "turnId",
      "epoch",
      ...(kind === "conversation-input"
        ? [
            "mode",
            "text",
            ...(Object.hasOwn(v ?? {}, "textRef") ? ["textRef"] : []),
          ]
        : kind === "conversation-input-cancel"
          ? ["inputId"]
          : []),
    ]);
    const run = {
      commandId: decodeId(o.commandId),
      conversationId: decodeSessionId(o.conversationId),
      turnId: decodeId(o.turnId),
      epoch: decodeId(o.epoch),
    };
    if (kind === "conversation-input")
      return {
        kind,
        ...run,
        mode: oneOf(o.mode, ["steer", "queue"]),
        ...messageFields(o, true),
      };
    return kind === "interrupt"
      ? { kind, ...run }
      : { kind, ...run, inputId: decodeId(o.inputId) };
  }
  if (kind === "conversation-rename") {
    const o = closed(v, ["kind", "commandId", "conversationId", "name"]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      conversationId: decodeSessionId(o.conversationId),
      name: decodeConversationName(o.name),
    };
  }
  if (kind === "conversation-archive") {
    const o = closed(v, ["kind", "commandId", "conversationId", "archived"]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      conversationId: decodeSessionId(o.conversationId),
      archived: bool(o.archived),
    };
  }

  const o = closed(v, ["kind", "commandId", "path", "epoch"]);
  return {
    kind: oneOf(o.kind, ["open-project"]),
    commandId: decodeId(o.commandId),
    path: text(o.path, 4096, true),
    epoch: decodeId(o.epoch),
  };
}
export function decodeChatTurn(v: unknown): ChatTurn {
  // Turns saved before `omitted` existed lack it; their flags read as unobserved.
  const keys = ["id", "epoch", "status", "items", "notice"];
  const current =
    v !== null && typeof v === "object" && Object.hasOwn(v, "omitted");
  const paged =
    v !== null && typeof v === "object" && Object.hasOwn(v, "transcript");
  const o = closed(v, [
    ...keys,
    ...(current ? ["omitted"] : []),
    ...(paged ? ["transcript"] : []),
    ...(Object.hasOwn(v ?? {}, "request") ? ["request"] : []),
    ...(Object.hasOwn(v ?? {}, "execution") ? ["execution"] : []),
    ...(Object.hasOwn(v ?? {}, "retry") ? ["retry"] : []),
  ]);
  const transcript = paged
    ? closed(o.transcript, [
        "pages",
        ...["page", "omitted"].filter((key) =>
          Object.hasOwn(o.transcript ?? {}, key),
        ),
      ])
    : null;
  const pages = transcript ? integer(transcript.pages, 0) : 0;
  const dropped =
    transcript?.omitted === undefined
      ? 0
      : integer(transcript.omitted, 0, pages);
  const omitted = current
    ? closed(o.omitted, ["thinking", "media", "other"])
    : null;
  return {
    ...(o.execution === undefined
      ? {}
      : { execution: decodeExecutionContext(o.execution) }),
    ...(o.retry === undefined ? {} : { retry: decodeModelRetry(o.retry) }),
    ...(o.request === undefined
      ? {}
      : { request: decodeModelActivity(o.request) }),
    id: decodeId(o.id),
    epoch: decodeId(o.epoch),
    status: oneOf(o.status, workflowTurnStatuses),
    notice: text(o.notice, 1024),
    ...(transcript
      ? {
          transcript: {
            pages,
            ...(dropped ? { omitted: dropped } : {}),
            ...(transcript.page === undefined
              ? {}
              : { page: integer(transcript.page, dropped + 1, pages) }),
          },
        }
      : {}),
    omitted: {
      thinking: omitted ? bool(omitted.thinking) : false,
      media: omitted ? bool(omitted.media) : false,
      other: omitted ? bool(omitted.other) : false,
    },
    items: list(o.items, 256, decodeChatItem),
  };
}
const ITEM_ROLES = ["user", "assistant", "tool", "thinking"] as const;
function decodeChatImages(v: unknown): ChatImage[] {
  return list(v, Number.MAX_SAFE_INTEGER, (value) => {
    const o = closed(value, [
      "entry",
      "index",
      "mimeType",
      ...(Object.hasOwn(value ?? {}, "live") ? ["live"] : []),
    ]);
    if (o.live !== undefined && o.live !== true)
      throw new ContractError("invalid");
    return {
      ...(o.live === undefined ? {} : { live: true as const }),
      entry: decodeEntryId(o.entry),
      index: integer(o.index, 0),
      mimeType: oneOf(o.mimeType, IMAGE_TYPES),
    };
  });
}
const PRESENTATION_KEYS = [
  "renderId",
  "version",
  "state",
  "durationMs",
  "exitCode",
] as const;
function presentationKeys(v: unknown): string[] {
  return PRESENTATION_KEYS.filter((key) => Object.hasOwn(v ?? {}, key));
}
function presentation(v: ChatPresentation): ChatPresentation {
  return {
    ...(v.renderId === undefined ? {} : { renderId: v.renderId }),
    ...(v.version === undefined ? {} : { version: v.version }),
    ...(v.state === undefined ? {} : { state: v.state }),
    ...(v.durationMs === undefined ? {} : { durationMs: v.durationMs }),
    ...(v.exitCode === undefined ? {} : { exitCode: v.exitCode }),
  };
}
function decodePresentation(o: Record<string, unknown>): ChatPresentation {
  return {
    ...(o.renderId === undefined
      ? {}
      : { renderId: text(o.renderId, 160, true) }),
    ...(o.version === undefined ? {} : { version: decodeHash(o.version) }),
    ...(o.state === undefined
      ? {}
      : {
          state: oneOf(o.state, [
            "pending",
            "streaming",
            "running",
            "completed",
            "failed",
            "canceled",
            "unavailable",
          ] as const),
        }),
    ...(o.durationMs === undefined
      ? {}
      : { durationMs: integer(o.durationMs, 0, 2147483647) }),
    ...(o.exitCode === undefined
      ? {}
      : { exitCode: integer(o.exitCode, -2147483648, 2147483647) }),
  };
}
function decodeChatActivity(v: unknown): ChatActivity {
  const o = closed(v, [
    "kind",
    "sequence",
    ...(Object.hasOwn(v ?? {}, "name") ? ["name"] : []),
  ]);
  const kind = oneOf(o.kind, ["waiting", "thinking", "text", "tool"] as const);
  if (o.name !== undefined && kind !== "tool")
    throw new ContractError("invalid");
  return {
    kind,
    sequence: integer(o.sequence, 0),
    ...(o.name === undefined ? {} : { name: text(o.name, 128) }),
  };
}
export function decodeChatItem(v: unknown): ChatItem {
  const i = closed(v, [
    ...presentationKeys(v),
    "id",
    "role",
    "text",
    "name",
    "args",
    "error",
    ...(Object.hasOwn(v ?? {}, "images") ? ["images"] : []),
  ]);
  return {
    ...decodePresentation(i),
    ...(i.images === undefined ? {} : { images: decodeChatImages(i.images) }),
    id: text(i.id, 160, true),
    role: oneOf(i.role, ITEM_ROLES),
    text: text(i.text, 256 * 1024),
    name: text(i.name, 128),
    args: text(i.args, 64 * 1024),
    error: bool(i.error),
  };
}
export function decodeChatStep(v: unknown): ChatStep {
  const o = closed(v, [
    ...presentationKeys(v),
    "id",
    "role",
    "text",
    "clipped",
    ...(Object.hasOwn(v ?? {}, "images") ? ["images"] : []),
    "name",
    "target",
    "error",
    "parts",
  ]);
  const step = {
    ...decodePresentation(o),
    ...(o.images === undefined ? {} : { images: decodeChatImages(o.images) }),
    id: text(o.id, 160, true),
    role: oneOf(o.role, ITEM_ROLES),
    text: text(o.text, STEP_TEXT_BYTES),
    clipped: bool(o.clipped),
    name: text(o.name, 128),
    target: text(o.target, TARGET_BYTES),
    error: bool(o.error),
    parts: integer(o.parts, 0),
  };
  if (
    (step.role === "tool" || step.role === "thinking") &&
    (step.text || step.clipped)
  )
    throw new ContractError("invalid");
  // Legacy thinking steps require readable text. New activity placeholders
  // explicitly carry state and identity, and cannot fabricate detail parts.
  if (step.role === "thinking") {
    if (
      !step.parts &&
      !(
        step.renderId &&
        [
          "streaming",
          "completed",
          "unavailable",
          "canceled",
          "failed",
        ].includes(step.state ?? "")
      )
    )
      throw new ContractError("invalid");
    if (step.parts && step.state !== undefined && step.state !== "completed")
      throw new ContractError("invalid");
  }
  return step;
}
function decodeTailCapture(v: unknown) {
  const o = closed(v, ["commandId", "sequence"]);
  return { commandId: decodeId(o.commandId), sequence: integer(o.sequence, 0) };
}
export function decodeChatTurnHeader(v: unknown): ChatTurnHeader {
  const o = closed(v, [
    ...(Object.hasOwn(v ?? {}, "capture") ? ["capture"] : []),
    ...(Object.hasOwn(v ?? {}, "activity") ? ["activity"] : []),
    ...(Object.hasOwn(v ?? {}, "request") ? ["request"] : []),
    "id",
    "status",
    "notice",
    "omitted",
    "steps",
    "stable",
    ...(Object.hasOwn(v ?? {}, "execution") ? ["execution"] : []),
    ...(Object.hasOwn(v ?? {}, "retry") ? ["retry"] : []),
    "entry",
    ...(Object.hasOwn(v ?? {}, "parent") ? ["parent"] : []),
    ...(Object.hasOwn(v ?? {}, "firstTokenMs") ? ["firstTokenMs"] : []),
    "at",
  ]);
  const omitted = closed(o.omitted, ["thinking", "media", "other"]);
  const steps = integer(o.steps, 0);
  return {
    ...(o.capture === undefined
      ? {}
      : { capture: decodeTailCapture(o.capture) }),
    ...(o.activity === undefined
      ? {}
      : { activity: decodeChatActivity(o.activity) }),
    ...(o.execution === undefined
      ? {}
      : { execution: decodeExecutionContext(o.execution) }),
    ...(o.retry === undefined ? {} : { retry: decodeModelRetry(o.retry) }),
    ...(o.request === undefined
      ? {}
      : { request: decodeModelActivity(o.request) }),
    id: decodeEntryId(o.id),
    entry: nullable(o.entry, decodeEntryId),
    ...(o.parent === undefined
      ? {}
      : { parent: nullable(o.parent, decodeEntryId) }),
    ...(o.firstTokenMs === undefined
      ? {}
      : { firstTokenMs: integer(o.firstTokenMs, 0, 2147483647) }),
    at: integer(o.at, 0),
    status: oneOf(o.status, CHAT_STATUSES),
    notice: text(o.notice, 1024),
    omitted: {
      thinking: bool(omitted.thinking),
      media: bool(omitted.media),
      other: bool(omitted.other),
    },
    steps,
    stable: integer(o.stable, 0, steps),
  };
}
export function decodeChatSummary(v: unknown): ChatSummary {
  const has = (key: string) =>
    v !== null && typeof v === "object" && Object.hasOwn(v, key);
  const o = closed(v, [
    "id",
    "title",
    "leaf",
    "status",
    "updatedAt",
    "origin",
    ...(has("cadence") ? ["cadence"] : []),
    ...(has("live") ? ["live"] : []),
    ...(has("archived") ? ["archived"] : []),
  ]);
  const liveHasStartedAt =
    has("live") &&
    o.live !== null &&
    typeof o.live === "object" &&
    Object.hasOwn(o.live, "startedAt");
  const live = has("live")
    ? closed(o.live, [
        "commandId",
        "epoch",
        ...(liveHasStartedAt ? ["startedAt"] : []),
      ])
    : null;
  if (has("archived") && o.archived !== true)
    throw new ContractError("invalid");
  return {
    id: decodeSessionId(o.id),
    title: text(o.title, 512, true),
    leaf: nullable(o.leaf, decodeEntryId),
    status: oneOf(o.status, CHAT_STATUSES),
    updatedAt: integer(o.updatedAt, 0),
    origin: oneOf(o.origin, ["terminal", "webui"]),
    ...(has("cadence") ? { cadence: bool(o.cadence) } : {}),
    ...(live
      ? {
          live: {
            commandId: decodeId(live.commandId),
            epoch: decodeId(live.epoch),
            ...(liveHasStartedAt
              ? { startedAt: integer(live.startedAt, 0) }
              : {}),
          },
        }
      : {}),
    ...(has("archived") ? { archived: true as const } : {}),
  };
}
function decodeChatAttempt(v: unknown): ChatAttempt {
  const o = closed(v, [
    "commandId",
    "text",
    "status",
    "notice",
    ...(Object.hasOwn(v ?? {}, "textRef") ? ["textRef"] : []),
  ]);
  return {
    commandId: decodeId(o.commandId),
    ...(o.textRef === undefined
      ? {}
      : { textRef: decodeMessageRef(o.textRef) }),
    text: text(o.text, UNDELIVERED_TEXT_BYTES),
    status: oneOf(o.status, CHAT_STATUSES),
    notice: text(o.notice, 1024),
  };
}
function decodeChatPending(v: unknown): ChatPending {
  const o = closed(v, ["commandId", "mode", "text"]);
  return {
    commandId: decodeId(o.commandId),
    mode: oneOf(o.mode, ["steer", "queue"]),
    text: text(o.text, PENDING_TEXT_BYTES),
  };
}
function decodeChatContext(v: unknown): ChatContext {
  const o = closed(v, ["tokens", "provider", "model"]);
  return {
    tokens: nullable(o.tokens, (n) => integer(n, 1)),
    provider: text(o.provider, 128),
    model: text(o.model, 256),
  };
}
function decodeChatCache(v: unknown): ChatCache {
  const o = closed(v, [
    "input",
    "read",
    "write",
    ...(Object.hasOwn(v ?? {}, "costUsd") ? ["costUsd"] : []),
  ]);
  return {
    input: integer(o.input, 0),
    read: integer(o.read, 0),
    write: integer(o.write, 0),
    ...(o.costUsd === undefined
      ? {}
      : {
          costUsd: (() => {
            const cost = o.costUsd;
            if (
              typeof cost !== "number" ||
              !Number.isFinite(cost) ||
              cost < 0 ||
              cost > 1_000_000_000
            )
              throw new ContractError("invalid");
            return Number(cost.toFixed(6));
          })(),
        }),
  };
}
function decodeChatTreeNode(v: unknown): ChatTreeNode {
  const o = closed(v, ["id", "parent", "text", "at", "leaf", "current"]);
  return {
    id: decodeEntryId(o.id),
    parent: nullable(o.parent, decodeEntryId),
    text: text(o.text, 1024),
    at: integer(o.at, 0),
    leaf: decodeEntryId(o.leaf),
    current: bool(o.current),
  };
}
export function decodeWorkbenchResult(v: unknown): WorkbenchResult {
  canonicalJson(v, 512 * 1024);
  const k = Object.getOwnPropertyDescriptor(v ?? {}, "kind")?.value;
  if (k === "text-upload") {
    const o = closed(v, ["kind", "commandId", "offset"]);
    return {
      kind: k,
      commandId: decodeId(o.commandId),
      offset: integer(o.offset, 1, 2 * MAX_USER_INPUT_TEXT_CHARS),
    };
  }
  if (k === "conversation-text") {
    const o = closed(v, ["kind", "data", "next"]);
    return {
      kind: k,
      data: partData(o.data),
      next: nullable(o.next, (n) =>
        integer(n, 1, 2 * MAX_USER_INPUT_TEXT_CHARS),
      ),
    };
  }
  if (k === "image-upload") {
    const o = closed(v, ["kind", "commandId", "imageId", "offset"]);
    return {
      kind: k,
      commandId: decodeId(o.commandId),
      imageId: decodeId(o.imageId),
      offset: integer(o.offset, 0),
    };
  }
  if (k === "conversation-image") {
    const o = closed(v, ["kind", "mimeType", "data", "next"]);
    return {
      kind: k,
      mimeType: oneOf(o.mimeType, IMAGE_TYPES),
      data: text(o.data, IMAGE_LIMITS.chunkChars, true),
      next: nullable(o.next, (n) => integer(n, 0)),
    };
  }
  if (k === "workflow-role-settings") {
    const o = closed(v, [
      "kind",
      "epoch",
      "roles",
      ...(Object.hasOwn(v ?? {}, "defaultModel") ? ["defaultModel"] : []),
      ...(Object.hasOwn(v ?? {}, "favoriteModels") ? ["favoriteModels"] : []),
    ]);
    return {
      kind: k,
      epoch: decodeId(o.epoch),
      roles: decodeRoleMap(o.roles, decodeModelSelector),
      ...(o.defaultModel === undefined
        ? {}
        : { defaultModel: nullable(o.defaultModel, decodeModelSelector) }),
      ...(o.favoriteModels === undefined
        ? {}
        : {
            favoriteModels: list(o.favoriteModels, 128, (entry) => {
              const s = text(entry, 384, true);
              if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s) || !s.includes("/"))
                throw new ContractError("invalid");
              return s;
            }),
          }),
    };
  }
  if (k === "conversation-context") {
    const o = closed(v, ["kind", "context"]);
    return { kind: k, context: decodeConversationContext(o.context) };
  }
  if (k === "conversation-models" || k === "models") {
    const o = closed(v, ["kind", "catalog"]);
    return { kind: k, catalog: decodeModelCatalog(o.catalog) };
  }
  if (k === "reloaded-models") {
    const o = closed(v, ["kind", "commandId", "catalog"]);
    return {
      kind: k,
      commandId: decodeId(o.commandId),
      catalog: decodeModelCatalog(o.catalog),
    };
  }
  if (k === "conversation-model") {
    const o = closed(v, ["kind", "commandId", "choice"]);
    return {
      kind: k,
      commandId: decodeId(o.commandId),
      choice: decodeModelChoiceState(o.choice),
    };
  }
  if (k === "workflow-transcript") {
    const o = closed(v, ["kind", "runId", "stepId", "turn"]);
    return {
      kind: k,
      runId: decodeId(o.runId),
      stepId: text(o.stepId, 160, true),
      turn: nullable(o.turn, decodeChatTurn),
    };
  }
  if (k === "workflow-wave") {
    const o = closed(v, ["kind", "runId", "wave"]);
    return {
      kind: k,
      runId: decodeId(o.runId),
      wave: decodeWorkflowWaveView(o.wave),
    };
  }
  if (k === "workflow-revisions") {
    const o = closed(v, ["kind", "runId", "revisions"]);
    return {
      kind: k,
      runId: decodeId(o.runId),
      revisions: decodeWorkflowRevisionsView(o.revisions),
    };
  }
  if (k === "workflow-amendment") {
    const o = closed(v, ["kind", "runId", "amendment"]);
    return {
      kind: k,
      runId: decodeId(o.runId),
      amendment: decodeWorkflowAmendmentView(o.amendment, decodeWorkflowCheck),
    };
  }
  if (k === "cadence-conversation") {
    const o = closed(v, ["kind", "state"]);
    return { kind: k, state: decodeCadenceConversation(o.state) };
  }
  if (k === "workflow-history-progress") {
    const o = closed(v, ["kind", "after", "scan"]);
    return {
      kind: k,
      after: nullable(o.after, decodeId),
      scan: decodeId(o.scan),
    };
  }
  if (k === "workflow-history") {
    const o = closed(v, ["kind", "entries", "next"]);
    const entries = list(o.entries, WORKFLOW_LIMITS.historyPage, (v) => {
      const e = closed(v, ["id", "run"]);
      const id = decodeId(e.id),
        run = nullable(e.run, decodeWorkflowRun);
      if (run && run.id !== id) throw new ContractError("invalid");
      return { id, run };
    });
    const next = nullable(o.next, decodeId);
    if (
      new Set(entries.map((e) => e.id)).size !== entries.length ||
      (next !== null && next !== entries.at(-1)?.id)
    )
      throw new ContractError("invalid");
    return { kind: k, entries, next };
  }
  if (k === "workflow-active") {
    const linked =
      v !== null && typeof v === "object" && Object.hasOwn(v, "links");
    const o = closed(v, ["kind", "runs", ...(linked ? ["links"] : [])]);
    const runs = list(o.runs, WORKFLOW_LIMITS.roster, decodeWorkflowRun);
    const links = linked
      ? list(o.links, WORKFLOW_LIMITS.roster, (value) => {
          const l = closed(value, ["runId", "conversationId"]);
          return {
            runId: decodeId(l.runId),
            conversationId: decodeSessionId(l.conversationId),
          };
        })
      : [];
    if (
      new Set(links.map((l) => l.runId)).size !== links.length ||
      links.some((l) => !runs.some((r) => r.id === l.runId))
    )
      throw new ContractError("invalid");
    return { kind: k, runs, links };
  }
  if (
    k === "cadence-design-edited" ||
    k === "cadence-design-cleared" ||
    k === "cadence-mode" ||
    k === "cadence-design-published"
  ) {
    const o = closed(v, ["kind", "commandId", "state"]);
    return {
      kind: k,
      commandId: decodeId(o.commandId),
      state: decodeCadenceConversation(o.state),
    };
  }
  // A complete finite reply fits the existing page ceiling. No arbitrary file body.
  const kind = Object.getOwnPropertyDescriptor(v ?? {}, "kind")?.value;
  if (kind === "workflow") {
    const o = closed(v, [
      "kind",
      "commandId",
      "response",
      ...(Object.hasOwn(v ?? {}, "receipt") ? ["receipt"] : []),
    ]);
    return {
      kind,
      commandId: nullable(o.commandId, decodeId),
      response: decodeWorkflowResponse(o.response),
      ...(o.receipt === undefined
        ? {}
        : { receipt: decodeCommandReceipt(o.receipt) }),
    };
  }

  if (kind === "conversation-active") {
    const o = closed(v, ["kind", "entries"]);
    return { kind, entries: list(o.entries, 8, decodeChatSummary) };
  }
  if (kind === "conversations") {
    const o = closed(v, ["kind", "entries", "next"]);
    return {
      kind,
      entries: list(o.entries, 200, decodeChatSummary),
      next: nullable(o.next, decodeChatCursor),
    };
  }
  if (kind === "conversation") {
    const o = closed(v, [
      "kind",
      "summary",
      "leaf",
      "continues",
      "turns",
      "branches",
      "runs",
      "attempt",
      ...(Object.hasOwn(v ?? {}, "commands") ? ["commands"] : []),
      ...(Object.hasOwn(v ?? {}, "context") ? ["context"] : []),
      ...(Object.hasOwn(v ?? {}, "cache") ? ["cache"] : []),
      ...(Object.hasOwn(v ?? {}, "pending") ? ["pending"] : []),
      ...(Object.hasOwn(v ?? {}, "undelivered") ? ["undelivered"] : []),
    ]);
    const summary = nullable(o.summary, decodeChatSummary),
      turns = integer(o.turns, 0);
    if (!summary && turns) throw new ContractError("invalid");
    return {
      kind,
      ...(o.commands === undefined
        ? {}
        : { commands: list(o.commands, 64, decodeId) }),
      ...(o.context === undefined
        ? {}
        : { context: decodeChatContext(o.context) }),
      ...(o.cache === undefined ? {} : { cache: decodeChatCache(o.cache) }),
      ...(o.pending === undefined
        ? {}
        : { pending: list(o.pending, WAITING_INPUTS, decodeChatPending) }),
      ...(o.undelivered === undefined
        ? {}
        : {
            undelivered: list(o.undelivered, WAITING_INPUTS, decodeChatAttempt),
          }),
      summary,
      leaf: nullable(o.leaf, decodeEntryId),
      continues: bool(o.continues),
      turns,
      branches: integer(o.branches, 0),
      runs: list(o.runs, 200, decodeId),
      attempt: nullable(o.attempt, decodeChatAttempt),
    };
  }
  if (kind === "conversation-tree") {
    const o = closed(v, ["kind", "conversationId", "nodes", "truncated"]);
    return {
      kind,
      conversationId: decodeSessionId(o.conversationId),
      nodes: list(o.nodes, TREE_NODES, decodeChatTreeNode),
      truncated: bool(o.truncated),
    };
  }

  if (kind === "conversation-turn") {
    const o = closed(v, [
      "kind",
      "conversationId",
      "leaf",
      "ordinal",
      "turn",
      "start",
      "steps",
    ]);
    const turn = decodeChatTurnHeader(o.turn),
      start = integer(o.start, 0),
      steps = list(o.steps, STEP_READ, decodeChatStep);
    if (start + steps.length > turn.steps) throw new ContractError("invalid");
    return {
      kind,
      conversationId: decodeSessionId(o.conversationId),
      leaf: nullable(o.leaf, decodeEntryId),
      ordinal: integer(o.ordinal, 0),
      turn,
      start,
      steps,
    };
  }
  if (kind === "conversation-step") {
    const o = closed(v, [
      "kind",
      "conversationId",
      "leaf",
      "turnId",
      "step",
      "part",
      "item",
    ]);
    return {
      kind,
      conversationId: decodeSessionId(o.conversationId),
      leaf: nullable(o.leaf, decodeEntryId),
      turnId: decodeEntryId(o.turnId),
      step: integer(o.step, 0),
      part: integer(o.part, 0),
      item: decodeChatItem(o.item),
    };
  }
  if (kind === "files" || kind === "directories") {
    const o = closed(v, ["kind", "path", "parent", "entries", "limited"]);
    return {
      kind,
      path: text(o.path, 4096),
      parent: nullable(o.parent, (p) => text(p, 4096)),
      limited: bool(o.limited),
      entries: list(o.entries, 200, (v) => {
        const e = closed(v, ["name", "path", "directory"]);
        return {
          name: text(e.name, 1024, true),
          path: text(e.path, 4096, true),
          directory: bool(e.directory),
        };
      }),
    };
  }
  if (kind === "file") {
    const hasPage = Object.hasOwn(v ?? {}, "page");
    const hasTotalPages = Object.hasOwn(v ?? {}, "totalPages");
    const o = closed(v, [
      "kind",
      "path",
      "text",
      "limited",
      ...(hasPage ? ["page"] : []),
      ...(hasTotalPages ? ["totalPages"] : []),
    ]);
    const page = hasPage ? integer(o.page, 1, 10_000) : undefined;
    const totalPages = hasTotalPages
      ? integer(o.totalPages, 1, 10_000)
      : undefined;
    if (
      (page !== undefined) !== (totalPages !== undefined) ||
      (page !== undefined && totalPages !== undefined && page > totalPages)
    )
      throw new ContractError("invalid");
    return {
      kind,
      path: text(o.path, 4096),
      text: text(o.text, 256 * 1024),
      limited: bool(o.limited),
      ...(page !== undefined && totalPages !== undefined
        ? { page, totalPages }
        : {}),
    };
  }
  if (kind === "file-part") {
    const o = closed(v, ["kind", "path", "size", "version", "data", "next"]);
    const size = integer(o.size, 0),
      data = text(o.data, (FILE_PART_BYTES / 3) * 4),
      next = nullable(o.next, (n) => integer(n, 1)),
      version = text(o.version, 32, true);
    if (
      size > FILE_DOWNLOAD_BYTES ||
      !/^[a-f0-9]{32}$/.test(version) ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        data,
      ) ||
      (next !== null && (next % FILE_PART_BYTES !== 0 || next >= size))
    )
      throw new ContractError("invalid");
    return { kind, path: text(o.path, 4096), size, version, data, next };
  }
  if (kind === "workspace-git") {
    const detailed = Object.hasOwn(v ?? {}, "detail");
    const tracked = Object.hasOwn(v ?? {}, "upstream");
    const o = closed(v, [
      "kind",
      "available",
      "branch",
      "detached",
      "dirty",
      "untracked",
      "ahead",
      "behind",
      ...(tracked ? ["upstream"] : []),
      ...(detailed ? ["detail"] : []),
    ]);
    const available = bool(o.available);
    if (
      !available &&
      (o.branch !== null || o.detached !== false || tracked || detailed)
    )
      throw new ContractError("invalid");
    return {
      kind,
      available,
      branch: nullable(o.branch, (b) => text(b, 255, true)),
      detached: bool(o.detached),
      dirty: integer(o.dirty, 0, 1_000_000),
      untracked: integer(o.untracked, 0, 1_000_000),
      ahead: integer(o.ahead, 0, 1_000_000),
      behind: integer(o.behind, 0, 1_000_000),
      ...(tracked ? { upstream: text(o.upstream, 255, true) } : {}),
      ...(detailed ? { detail: gitDetail(o.detail) } : {}),
    };
  }
  if (kind === "projects") {
    const o = closed(v, ["kind", "entries"]);
    return {
      kind,
      entries: list(o.entries, 128, (v) => {
        const e = closed(v, ["path", "current"]);
        return { path: text(e.path, 4096, true), current: bool(e.current) };
      }),
    };
  }
  if (kind === "accepted") {
    const hasChoice =
      v !== null && typeof v === "object" && Object.hasOwn(v, "choice");
    const o = closed(v, [
      "kind",
      "commandId",
      ...(hasChoice ? ["choice"] : []),
    ]);
    return {
      kind,
      commandId: decodeId(o.commandId),
      ...(hasChoice ? { choice: decodeModelChoiceState(o.choice) } : {}),
    };
  }
  const o = closed(v, ["kind", "commandId", "path", "link"]);
  return {
    kind: oneOf(o.kind, ["project"]),
    commandId: decodeId(o.commandId),
    path: text(o.path, 4096, true),
    link: text(o.link, 8192, true),
  };
}
