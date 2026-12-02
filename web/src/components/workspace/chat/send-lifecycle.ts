/** Presentation state for one mounted conversation/draft namespace. A recovered
 * operation has no execution continuation. Only captureSend/dispatchSend and
 * the reader, not transcript presentation identity, can admit/confirm a Send. */
import type { CadenceConversation } from "../../../../../src/service/contracts/workbench.ts";
import { decodeAnchor } from "../../../client/conversation-anchor";
import {
  type ConversationView,
  type LoadedTurn,
  unsettled,
} from "../../../client/conversation-reader";
import { modelDraftConsumed } from "../../../client/conversation-send";
import { stored } from "./types";

type Source =
  | "send"
  | "edit"
  | "cadence-send"
  | "cadence-exit"
  | "prepare"
  | "legacy-message"
  | "unknown";
export interface SendPresentation {
  commandId: string;
  source: Source;
  /** null means latest; absent in older storage, never inferred from wire head. */
  view?: string | null;
  follow: boolean;
  anchorTurn?: string;
  exitRevision?: number;
}
export interface SendOperation extends SendPresentation {
  phase: "preparing" | "model" | "dispatched" | "unknown" | "recovered";
  consumesModel: boolean;
  rememberPrompt: boolean;
  resolving: boolean;
  error?: string;
}

export const dispatched = (op: SendOperation) =>
  op.phase === "dispatched" ||
  op.phase === "recovered" ||
  op.phase === "unknown";
const quiet = (op: SendPresentation) =>
  op.source === "send" || op.source === "legacy-message";

/** A receipt unlocks immediately. Keep just enough attribution to consume the
 * terminal turn/attempt and, for an atomic exit, its independent mode read. */
interface Readback {
  turnDone: boolean;
  exitRevision?: number;
}
export interface Lifecycle {
  active: SendOperation | null;
  reads: ReadonlyMap<string, Readback>;
  receipt?: { id: string; audience: "routine" | "visible" | "history" };
}
export type SendEvent =
  | { type: "begin"; operation: SendOperation }
  | {
      type:
        | "model"
        | "resume"
        | "dispatch"
        | "observe"
        | "matched"
        | "none"
        | "cancel";
      id: string;
    }
  | { type: "unknown"; id: string; error: string }
  | { type: "navigate" }
  | { type: "input-received"; id: string }
  | { type: "readback"; id: string; turnDone: boolean; modeDone: boolean };

export function advance(state: Lifecycle, event: SendEvent): Lifecycle {
  const op = state.active;
  if (event.type === "begin")
    return op ? state : { ...state, active: event.operation };
  if (event.type === "input-received")
    return { ...state, receipt: { id: event.id, audience: "visible" } };
  if (event.type === "navigate") {
    if (!op) return state;
    if (!dispatched(op)) return { ...state, active: null };
    return op.follow ? { ...state, active: { ...op, follow: false } } : state;
  }
  if (event.type === "readback") {
    const prior = state.reads.get(event.id);
    if (!prior) return state;
    const turnDone = prior.turnDone || event.turnDone;
    const exitRevision = event.modeDone ? undefined : prior.exitRevision;
    const done =
      turnDone && exitRevision === undefined && op?.commandId !== event.id;
    if (
      !done &&
      prior.turnDone === turnDone &&
      prior.exitRevision === exitRevision
    )
      return state;
    const reads = new Map(state.reads);
    if (done) reads.delete(event.id);
    else reads.set(event.id, { turnDone, exitRevision });
    return { ...state, reads };
  }
  if (!op || event.id !== op.commandId) return state;
  switch (event.type) {
    case "cancel":
      return dispatched(op) ? state : { ...state, active: null };
    case "model":
      return op.phase === "preparing"
        ? { ...state, active: { ...op, phase: "model" } }
        : state;
    case "resume":
      return op.phase === "model"
        ? { ...state, active: { ...op, phase: "preparing" } }
        : state;
    case "dispatch": {
      if (op.phase !== "preparing") return state;
      const reads = quiet(op)
        ? new Map(state.reads).set(event.id, {
            turnDone: false,
            exitRevision: op.exitRevision,
          })
        : state.reads;
      return { ...state, reads, active: { ...op, phase: "dispatched" } };
    }
    case "observe":
      return (op.phase === "unknown" || op.phase === "recovered") &&
        !op.resolving
        ? { ...state, active: { ...op, resolving: true } }
        : state;
    case "unknown":
      return op.phase === "dispatched"
        ? { ...state, active: { ...op, phase: "unknown", error: event.error } }
        : state;
    case "none": {
      if (op.phase !== "dispatched" && op.phase !== "recovered") return state;
      const reads = new Map(state.reads);
      reads.delete(event.id);
      return { ...state, active: null, reads };
    }
    case "matched": {
      if (!dispatched(op)) return state;
      const history = op.phase === "recovered" && !op.resolving;
      return {
        ...state,
        active: null,
        receipt: op.consumesModel
          ? {
              id: event.id,
              audience: history ? "history" : quiet(op) ? "routine" : "visible",
            }
          : state.receipt,
      };
    }
  }
}

function savedPresentation(
  text: string,
  id: string,
  model: boolean,
): SendPresentation | undefined {
  try {
    const p = JSON.parse(text);
    if (
      !p ||
      p.commandId !== id ||
      !(p.view === null || typeof p.view === "string") ||
      typeof p.follow !== "boolean" ||
      !(p.anchorTurn === undefined || typeof p.anchorTurn === "string") ||
      !(
        p.exitRevision === undefined ||
        (Number.isSafeInteger(p.exitRevision) &&
          p.exitRevision >= 0 &&
          (p.source === "send" || p.source === "edit"))
      ) ||
      !(model
        ? ["send", "edit", "cadence-send"].includes(p.source)
        : p.source === "cadence-exit") ||
      (p.source === "edit" && !p.anchorTurn)
    )
      return;
    return {
      commandId: id,
      source: p.source,
      view: p.view,
      follow: p.follow,
      anchorTurn: p.anchorTurn,
      exitRevision: p.exitRevision,
    };
  } catch {
    return;
  }
}

// A transport can settle after its workspace unmounts. Keep only its definite
// refusal (never a request) beside the exact tab-local pending ID. A new mount
// may already be observing that ID by the time the old HTTP promise settles.
const refusalEvents = new EventTarget();
function clearSavedSend(key: string) {
  sessionStorage.removeItem(`${key}:pending`);
  sessionStorage.removeItem(`${key}:model-command`);
  sessionStorage.removeItem(`${key}:send-presentation`);
}
export function saveDetachedRefusal(key: string, id: string, code: string) {
  if (stored(`${key}:pending`) !== id) return;
  try {
    sessionStorage.setItem(`${key}:send-refusal`, JSON.stringify([id, code]));
    clearSavedSend(key);
    refusalEvents.dispatchEvent(new Event(key));
  } catch {
    /* No persistent pending state without storage. */
  }
}
export function observeDetachedRefusal(
  key: string,
  accept: (id: string, code: string) => void,
) {
  const read = () => {
    const value = stored(`${key}:send-refusal`);
    if (!value) return;
    try {
      const [id, code] = JSON.parse(value);
      const pending = stored(`${key}:pending`);
      if (
        typeof code === "string" &&
        typeof id === "string" &&
        id &&
        (!pending || pending === id)
      )
        accept(id, code);
      sessionStorage.removeItem(`${key}:send-refusal`);
    } catch {
      /* Ignore an unreadable browser marker. */
    }
  };
  refusalEvents.addEventListener(key, read);
  read();
  return () => refusalEvents.removeEventListener(key, read);
}

export function recoverSend(key: string): Lifecycle {
  const id = stored(`${key}:pending`);
  if (!id) return { active: null, reads: new Map() };
  const model = modelDraftConsumed(id, stored(`${key}:model-command`));
  const anchor = decodeAnchor(stored(`${key}:anchor`));
  const presentation: SendPresentation = savedPresentation(
    stored(`${key}:send-presentation`),
    id,
    model,
  ) ?? {
    commandId: id,
    source: model
      ? anchor?.kind === "edit"
        ? "edit"
        : "legacy-message"
      : "unknown",
    anchorTurn: anchor?.turnId,
    follow: !!anchor,
  };
  return {
    active: {
      ...presentation,
      phase: "recovered",
      consumesModel: model,
      rememberPrompt: model,
      resolving: false,
    },
    reads: quiet(presentation)
      ? new Map([
          [id, { turnDone: false, exitRevision: presentation.exitRevision }],
        ])
      : new Map(),
  };
}

export function persistSend(
  key: string,
  before: SendOperation | null,
  after: SendOperation | null,
) {
  try {
    if (after?.phase === "dispatched" && before?.phase === "preparing") {
      sessionStorage.setItem(`${key}:pending`, after.commandId);
      if (after.consumesModel)
        sessionStorage.setItem(`${key}:model-command`, after.commandId);
      else sessionStorage.removeItem(`${key}:model-command`);
    } else if (
      !before ||
      !dispatched(before) ||
      stored(`${key}:pending`) !== before.commandId
    )
      return;
    if (!after) {
      clearSavedSend(key);
    } else if (
      before?.phase === "preparing" ||
      before?.follow !== after.follow
    ) {
      const { commandId, source, follow, view, anchorTurn, exitRevision } =
        after;
      sessionStorage.setItem(
        `${key}:send-presentation`,
        JSON.stringify({
          commandId,
          source,
          follow,
          view,
          anchorTurn,
          exitRevision,
        }),
      );
    }
  } catch {
    /* Storage is optional; never replay. */
  }
}

export function projectSend(
  op: SendOperation | null,
  matched: boolean,
  recoveryReadFinished: boolean,
) {
  const inFlight = op?.phase === "preparing" || op?.phase === "dispatched";
  const unresolved =
    op?.phase === "unknown" ||
    (op?.phase === "recovered" && recoveryReadFinished);
  return {
    inFlight,
    routine: inFlight && quiet(op),
    unresolved: unresolved && !matched ? op.commandId : "",
  };
}

/** These identities classify a displayed change; they do not confirm a send. */
function turnOwner(turn: LoadedTurn | undefined, reads: Lifecycle["reads"]) {
  if (!turn) return undefined;
  const match = /^command:(.+):user$/.exec(turn.renderId ?? "");
  if (match) return reads.has(match[1]) ? match[1] : undefined;
  return reads.has(turn.header.id) ? turn.header.id : undefined;
}

type Frame = Pick<ConversationView, "count" | "turns" | "attempt"> & {
  branch: string | null;
  status?: string;
  mode: CadenceConversation;
  proposal?: string;
};
export function independentChange(
  last: Frame | null,
  next: Frame | null,
  reads: Lifecycle["reads"],
) {
  if (!last || !next || last.branch !== next.branch) return false;
  const mode = next.mode;
  if (last.mode.enabled !== mode.enabled || last.proposal !== next.proposal) {
    const revision = mode.head ? reads.get(mode.head)?.exitRevision : undefined;
    if (
      !(
        revision !== undefined &&
        last.mode.enabled &&
        last.mode.revision === revision &&
        mode.revision === revision + 1 &&
        !mode.enabled &&
        mode.proposal === null
      )
    )
      return true;
  }
  let showsOwnTurn = false;
  let replacesTail = false;
  const prior = new Map(last.turns.map((turn) => [turn.ordinal, turn]));
  for (const turn of next.turns) {
    const was = prior.get(turn.ordinal);
    // Loading earlier history alone isn't a conversation update.
    const identityChanged =
      (was?.renderId ?? was?.header.id) !== (turn.renderId ?? turn.header.id);
    const shortenedTail =
      next.count < last.count &&
      turn.ordinal === next.count - 1 &&
      identityChanged;
    const changed = was
      ? identityChanged ||
        was.header.status !== turn.header.status ||
        was.header.activity?.kind !== turn.header.activity?.kind
      : turn.ordinal >= last.count || shortenedTail;
    if (changed) {
      if (!turnOwner(turn, reads)) return true;
      showsOwnTurn = true;
      if (shortenedTail) replacesTail = true;
    }
  }
  // Continuing an earlier turn replaces the old suffix with the accepted
  // message. A shortened path alone is not independent of that replacement.
  if (next.count < last.count && !replacesTail) return true;
  if (
    next.count > last.count &&
    !next.turns.some((turn) => turn.ordinal === last.count)
  )
    return true;
  const attemptChanged =
    JSON.stringify(last.attempt) !== JSON.stringify(next.attempt);
  if (
    attemptChanged &&
    (next.attempt
      ? !reads.has(next.attempt.commandId)
      : last.attempt && !reads.has(last.attempt.commandId) && !showsOwnTurn)
  )
    return true;
  if (last.status === next.status) return false;
  const latest = next.turns.at(-1);
  const turnStatus =
    latest && latest.header.status === next.status && turnOwner(latest, reads);
  const attemptStatus =
    attemptChanged &&
    next.attempt &&
    next.attempt.status === next.status &&
    reads.has(next.attempt.commandId);
  return !turnStatus && !attemptStatus;
}

export function readbacks(
  reads: Lifecycle["reads"],
  view: ConversationView,
  mode?: CadenceConversation,
): SendEvent[] {
  if (!reads.size) return [];
  const done = new Set<string>();
  if (view.summary !== undefined && !view.error) {
    for (const turn of view.turns) {
      const id = turnOwner(turn, reads);
      if (
        id &&
        !unsettled(turn.header.status) &&
        view.summary?.live?.commandId !== id
      )
        done.add(id);
    }
    if (view.attempt && !unsettled(view.attempt.status))
      done.add(view.attempt.commandId);
  }
  return Array.from(reads, ([id, read]) => ({
    type: "readback",
    id,
    turnDone: done.has(id),
    modeDone:
      read.exitRevision !== undefined &&
      !!mode &&
      mode.revision > read.exitRevision,
  }));
}

export type FeedbackFrame = Frame;
