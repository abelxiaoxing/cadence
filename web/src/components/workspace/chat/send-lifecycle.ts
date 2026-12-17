/** Presentation state for one mounted conversation/draft namespace. A recovered
 * operation has no execution continuation and no message to echo. Only
 * captureSend/dispatchSend and the reader, not transcript presentation
 * identity, can admit/confirm a Send. */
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
  /** The message this tab shows at once. Only the Send that captured its text
   * carries it: it is never stored, so a recovered operation has none. */
  text?: string;
  /** The draft the message was sent from, by identity. Its composer stays
   * empty only while it is still that very draft. Never stored. */
  entry?: object;
}

export const dispatched = (op: SendOperation) =>
  op.phase === "dispatched" ||
  op.phase === "recovered" ||
  op.phase === "unknown";
/** An ordinary message and a Cadence message alike: their own receipt and
 * their own turn are the user's Send coming back, not news about the
 * conversation. */
const quiet = (op: SendPresentation) =>
  op.source === "send" ||
  op.source === "legacy-message" ||
  op.source === "cadence-send";

/** The user's own message standing in the transcript from its Send's first
 * frame until the reader shows that command's own row, or, when nothing was
 * delivered, among the rows waiting to be put back. Its text lives in this
 * tab only. */
export interface SendEcho {
  commandId: string;
  text: string;
  /** Local capture timestamp for aligned user-turn header presentation. */
  at?: number;
  /** The branch it was written on; null is latest. */
  view: string | null;
  /** The draft it was sent from, while nothing has edited that draft. */
  entry?: object;
  /** Nothing reached the conversation: a definite refusal or an abandoned
   * preparation, or an outcome still being observed. */
  undelivered?: "failed" | "unknown";
}
const echoOf = (op: SendOperation): SendEcho | null =>
  op.text === undefined
    ? null
    : {
        commandId: op.commandId,
        text: op.text,
        at: Date.now(),
        view: op.view ?? null,
        ...(op.entry ? { entry: op.entry } : {}),
      };

/** A Send that delivered nothing leaves its message with the undelivered
 * rows; nothing here sends it again. */
function notDelivered(
  state: Lifecycle,
  status: "failed" | "unknown",
): Partial<Pick<Lifecycle, "echo" | "undelivered">> {
  const echo = state.echo;
  return echo
    ? {
        echo: null,
        undelivered: [...state.undelivered, { ...echo, undelivered: status }],
      }
    : {};
}

/** A message whose Send delivered nothing, waiting to be put back. */
export type UndeliveredEcho = SendEcho & {
  undelivered: "failed" | "unknown";
};

/** A receipt unlocks immediately. Keep just enough attribution to consume the
 * terminal turn/attempt and, for an atomic exit, its independent mode read. */
interface Readback {
  turnDone: boolean;
  exitRevision?: number;
}
export interface Lifecycle {
  active: SendOperation | null;
  /** The in-flight message standing in the transcript. */
  echo: SendEcho | null;
  /** Messages whose Send delivered nothing, oldest first. */
  undelivered: UndeliveredEcho[];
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
  | { type: "readback"; id: string; turnDone: boolean; modeDone: boolean }
  /** The conversation shows this command's own row, or the user put its
   * undelivered text back; either way this tab's copy of it yields. */
  | { type: "echo-retired"; id: string };

export function advance(state: Lifecycle, event: SendEvent): Lifecycle {
  const op = state.active;
  if (event.type === "begin")
    return op
      ? state
      : { ...state, active: event.operation, echo: echoOf(event.operation) };
  if (event.type === "input-received")
    return { ...state, receipt: { id: event.id, audience: "visible" } };
  if (event.type === "echo-retired") {
    const echoed = state.echo?.commandId === event.id;
    const waiting = state.undelivered.findIndex(
      (echo) => echo.commandId === event.id,
    );
    if (!echoed && waiting < 0) return state;
    return {
      ...state,
      echo: echoed ? null : state.echo,
      undelivered:
        waiting < 0
          ? state.undelivered
          : state.undelivered.filter((_, at) => at !== waiting),
    };
  }
  if (event.type === "navigate") {
    if (!op) return state;
    // Abandoned before its dispatch: nothing reached the conversation.
    if (!dispatched(op))
      return { ...state, active: null, ...notDelivered(state, "failed") };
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
      return dispatched(op)
        ? state
        : { ...state, active: null, ...notDelivered(state, "failed") };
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
        ? {
            ...state,
            active: { ...op, phase: "unknown", error: event.error },
            ...notDelivered(state, "unknown"),
          }
        : state;
    case "none": {
      if (op.phase !== "dispatched" && op.phase !== "recovered") return state;
      const reads = new Map(state.reads);
      reads.delete(event.id);
      return {
        ...state,
        active: null,
        reads,
        ...notDelivered(state, "failed"),
      };
    }
    case "matched": {
      if (!dispatched(op)) return state;
      const history = op.phase === "recovered" && !op.resolving;
      // An outcome that was unknown is now confirmed: the message is on its
      // way again, not waiting to be put back. A followed Send is read on
      // latest, where its own row turns up.
      const uncertain = state.undelivered.find(
        (echo) => echo.commandId === event.id && echo.undelivered === "unknown",
      );
      const echoed = state.echo ?? uncertain;
      return {
        ...state,
        active: null,
        echo: echoed
          ? {
              commandId: echoed.commandId,
              text: echoed.text,
              view: op.follow ? null : echoed.view,
              ...(echoed.entry ? { entry: echoed.entry } : {}),
            }
          : null,
        undelivered:
          uncertain && !state.echo
            ? state.undelivered.filter((echo) => echo !== uncertain)
            : state.undelivered,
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
  if (!id)
    return { active: null, echo: null, undelivered: [], reads: new Map() };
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
    // Nothing captured here holds the text, so a recovered Send never echoes.
    echo: null,
    undelivered: [],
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

/** These identities classify a displayed turn; they do not confirm a send. */
function turnOwner(turn: LoadedTurn | undefined, reads: Lifecycle["reads"]) {
  if (!turn) return undefined;
  const match = /^command:(.+):user$/.exec(turn.renderId ?? "");
  if (match) return reads.has(match[1]) ? match[1] : undefined;
  return reads.has(turn.header.id) ? turn.header.id : undefined;
}

/** The conversation itself shows this command's message, as a turn or as an
 * attempt: this tab's echo of it yields in that same frame. An accepted
 * command ID alone is not a displayed message. */
export function viewOwns(
  id: string,
  view: Pick<ConversationView, "turns" | "attempt" | "undelivered">,
) {
  return (
    view.turns.some(
      (turn) => turn.renderId === `command:${id}:user` || turn.header.id === id,
    ) ||
    view.attempt?.commandId === id ||
    view.undelivered.some((input) => input.commandId === id)
  );
}

export function readbacks(
  reads: Lifecycle["reads"],
  view: Pick<ConversationView, "turns" | "summary" | "attempt" | "error">,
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
