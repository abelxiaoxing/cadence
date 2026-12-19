/** Pure mode/send eligibility derivations and synced context revision updates
 * extracted from `ChatWorkspace.tsx`. */
import type {
  CadenceConversation,
  ChatSummary,
} from "../../../../../src/service/contracts/workbench.ts";
import { cadenceInput } from "../../../client/use-workbench";
import { cadenceExit } from "../../../client/workflow-entry";
import type { MessageKey } from "../../../i18n/locale";

export type PendingCadenceMode = "enter" | "exit" | null;

export interface WorkspaceModeAndSend {
  readonly effectivePendingMode: PendingCadenceMode;
  readonly slashCadence: boolean;
  readonly phraseExit: boolean;
  readonly nextCadence: boolean;
  readonly canResume: boolean;
  readonly canSend: boolean;
  readonly canPrepareOnly: boolean;
  readonly canExit: boolean;
}

export function deriveWorkspaceModeAndSend(input: {
  shownDraft: string;
  cadence: boolean;
  cadenceKnown: boolean;
  pendingMode: PendingCadenceMode;
  enabled: boolean;
  actionsReady: boolean;
  hasPrepareForSend: boolean;
  activitySelected: boolean;
  summary?: ChatSummary | null;
  contextKnown: boolean;
  observed: boolean;
  conversationError?: string;
  contextError?: string;
  modeObserved: boolean;
  workflowError?: string;
  stateNotice?: string;
  running: boolean;
  busy: boolean;
  pending: string;
  awaitingModel: boolean;
}): WorkspaceModeAndSend {
  const effectivePendingMode: PendingCadenceMode =
    input.cadenceKnown &&
    ((input.cadence && input.pendingMode === "enter") ||
      (!input.cadence && input.pendingMode === "exit"))
      ? null
      : input.pendingMode;
  const slashCadence =
    cadenceInput(input.shownDraft, "chat").mode === "cadence";
  const phraseExit = input.cadence && cadenceExit(input.shownDraft);
  const nextCadence = slashCadence
    ? true
    : phraseExit
      ? false
      : input.cadence
        ? effectivePendingMode !== "exit"
        : effectivePendingMode === "enter";

  const canResume =
    input.enabled &&
    !(input.activitySelected && !input.summary) &&
    input.contextKnown &&
    input.observed &&
    !input.conversationError &&
    input.modeObserved &&
    !(input.cadence && (input.workflowError || input.stateNotice)) &&
    !input.busy &&
    !input.pending;
  const canSend = canResume && !input.awaitingModel;

  // A failed read must not strand a half-started owner behind an unreadable
  // conversation. Explicit Send may prepare it, but cannot infer or rebase the
  // missing head: the user reviews the restored context and sends again.
  const canPrepareOnly =
    input.hasPrepareForSend &&
    input.enabled &&
    (!!input.conversationError || !!input.contextError) &&
    input.conversationError !== "retired-conversation" &&
    input.contextError !== "retired-conversation" &&
    !input.stateNotice &&
    !input.running &&
    !input.busy &&
    !input.pending &&
    !input.awaitingModel;

  const canExit =
    (input.actionsReady || input.hasPrepareForSend) &&
    input.contextKnown &&
    input.observed &&
    input.cadenceKnown &&
    !input.conversationError &&
    !input.busy &&
    !input.pending &&
    !input.running;

  return {
    effectivePendingMode,
    slashCadence,
    phraseExit,
    nextCadence,
    canResume,
    canSend,
    canPrepareOnly,
    canExit,
  };
}

export type ModeToggleOutcome =
  | { kind: "clear" }
  | { kind: "noop" }
  | { kind: "refuse"; message: MessageKey }
  | { kind: "toggle"; target: "enter" | "exit" };

export function resolveModeToggleOutcome(input: {
  running: boolean;
  cadenceKnown: boolean;
  effectivePendingMode: PendingCadenceMode;
  slashCadence: boolean;
  phraseExit: boolean;
  cadence: boolean;
}): ModeToggleOutcome {
  if (input.running) {
    return input.cadenceKnown && input.effectivePendingMode !== null
      ? { kind: "clear" }
      : { kind: "noop" };
  }
  if (input.slashCadence) {
    return {
      kind: "refuse",
      message: "Remove the /cadence prefix to send as an ordinary message.",
    };
  }
  if (input.phraseExit) {
    return {
      kind: "refuse",
      message: "Edit the exit command to stay in Cadence mode.",
    };
  }
  return { kind: "toggle", target: input.cadence ? "exit" : "enter" };
}

export function deriveWorkspaceEntryAttribute(input: {
  centerEntry: boolean;
  received: string;
  hasRecord: boolean;
}): "new" | "received" | "history" | "unobserved" {
  if (input.centerEntry) return "new";
  if (input.received) return "received";
  if (input.hasRecord) return "history";
  return "unobserved";
}

export interface SyncedContextRange {
  epoch: string;
  from: number | "unobserved";
  min: number;
  max: number;
}

export function nextSyncedContextRange(
  prev: SyncedContextRange | null,
  epoch: string,
  observedContextRev: number | "unobserved",
  configRev: number,
): SyncedContextRange {
  const targetRev = configRev - 1;
  const base =
    prev && prev.epoch === epoch
      ? prev
      : {
          epoch,
          from: observedContextRev,
          min:
            typeof observedContextRev === "number"
              ? observedContextRev
              : targetRev,
          max: targetRev,
        };
  return {
    epoch,
    from: base.from,
    min: Math.min(base.min, targetRev),
    max: Math.max(base.max, targetRev),
  };
}

export type WorkspaceNoticeState = Pick<CadenceConversation, "notice">;
