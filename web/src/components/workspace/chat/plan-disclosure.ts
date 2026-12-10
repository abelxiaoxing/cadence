/** Workspace-local presentation evidence. None of these values is an action ticket or a grant. */
import type { CadenceConversation } from "../../../../../src/service/contracts/workbench.ts";
import { CURRENT_WORKFLOW_PLAN_VERSION } from "../../../../../src/service/contracts/workflow.ts";
import type { PendingSend } from "../../../client/conversation-send";
import type { useWorkbench } from "../../../client/use-workbench";

type Pass = Pick<ReturnType<typeof useWorkbench>, "scope" | "revision">;
type Attachment = { allocation?: AbortSignal; epoch?: string };
type View = Attachment & {
  location: { workspaceId: string; id: string; latest: boolean };
  reader: object;
  retired: boolean;
  version?: number;
  unreadable: boolean;
};
type Sample = Pass & {
  view: View;
  binding: string;
  key: string;
  leaf: string | null;
  observed: boolean;
  failed: boolean;
  read?: CadenceConversation;
  running: boolean;
  live?: string;
  ownerAccepted?: string;
};
type Observation = {
  sample?: Sample;
  view?: View;
  interval: number;
  faults: number;
  refresh: number;
  fence?: Pass;
  last?: CadenceConversation;
  live?: string;
  settledLeaf?: string | null;
  publication?: string;
  seen: ReadonlySet<string>;
};
const empty: Observation = {
  interval: 0,
  faults: 0,
  refresh: 0,
  seen: new Set(),
};
export function planKey(state?: CadenceConversation) {
  return state?.enabled && state.proposal
    ? JSON.stringify([
        state.id,
        state.head,
        state.proposal.id,
        state.proposal.digest,
      ])
    : "";
}
export function sameInterval(a: View | undefined, b: View) {
  if (
    !a ||
    a.location !== b.location ||
    a.reader !== b.reader ||
    a.allocation !== b.allocation ||
    a.unreadable !== b.unreadable ||
    a.retired !== b.retired
  )
    return false;
  // A read-only refresh may temporarily withhold the ready ticket, but it
  // doesn't replace this allocation's last known epoch/attachment version.
  const matches = (x: unknown, y: unknown) =>
    x === y || (!!b.allocation && (x === undefined || y === undefined));
  return matches(a.epoch, b.epoch) && matches(a.version, b.version);
}
function watching(view: View) {
  return view.location.latest && !view.retired && !view.unreadable;
}
/** Only the owner's final turn record ties choices to a proposal. In particular,
 * an existing proposal beside a submitted batch is not that batch's result. */
export function submissionFor(state?: CadenceConversation) {
  const s = state?.designSubmission;
  return s &&
    state?.enabled &&
    !state.notice &&
    state.design?.submitted &&
    s.conversationId === state.id &&
    s.designId === state.design.id &&
    s.designRevision === state.design.revision &&
    s.commandId === state.head
    ? s
    : undefined;
}
export function designProposal(state?: CadenceConversation) {
  const s = submissionFor(state);
  const p = state?.proposal;
  return s?.status === "ready" &&
    s.source &&
    s.fileSeal &&
    p?.plan.outcomes?.length &&
    p.id === s.proposalId &&
    p.digest === s.digest &&
    (p.revalidatedFrom
      ? s.sourceProposalId !== p.id
      : s.sourceProposalId === p.id)
    ? p
    : undefined;
}
function newPlan(read: CadenceConversation, prior: CadenceConversation) {
  const p = read.proposal;
  return (
    read.enabled &&
    !!p &&
    p.id !== prior.proposal?.id &&
    p.plan.version === CURRENT_WORKFLOW_PLAN_VERSION &&
    !p.revalidatedFrom
  );
}

// Passive evidence never crosses a reader, attachment, failed read or real
// departure. The first successful GET in the new interval is a baseline.
function observe(previous: Observation, sample: Sample): Observation {
  const { view, read, live, leaf } = sample;
  const changed = !sameInterval(previous.view, view);
  const fault =
    (sample.failed && !previous.sample?.failed) ||
    (view.unreadable && !previous.view?.unreadable);
  const next =
    changed || fault
      ? {
          ...empty,
          interval: previous.interval + 1,
          faults: previous.faults + Number(fault),
          refresh: previous.refresh,
          fence: changed ? undefined : previous.fence,
        }
      : { ...previous };
  next.sample = sample;
  next.view =
    !changed && view.allocation
      ? {
          ...view,
          epoch: view.epoch ?? previous.view?.epoch,
          version: view.version ?? previous.view?.version,
        }
      : view;
  if (changed && previous.view && watching(view)) {
    next.fence = { scope: sample.scope, revision: sample.revision };
    next.refresh++;
  }
  if (!watching(view) || sample.failed) return next;
  if (sample.running) {
    if (live) next.live = live;
    next.settledLeaf = undefined;
  } else if (sample.observed) {
    if (next.settledLeaf !== undefined && next.settledLeaf !== leaf)
      next.live = undefined;
    next.settledLeaf = leaf;
  }
  if (!read) return next;
  if (next.fence) {
    if (
      sample.scope === next.fence.scope &&
      (sample.revision === undefined ||
        sample.revision <= (next.fence.revision ?? -1))
    )
      return next;
    next.fence = undefined;
  }
  const prior = next.last;
  next.last = read;
  if (prior && read.head !== prior.head && next.live === prior.head)
    next.live = undefined;
  const key = planKey(read);
  if (!prior || planKey(prior) !== key || prior.head !== read.head) {
    next.publication = undefined;
    if (key && read.proposal && read.head) {
      const identity = JSON.stringify([read.proposal.id, read.proposal.digest]);
      if (!next.seen.has(identity)) {
        // A disabled, empty record cannot have supplied an inherited B:
        // entering this head and publishing exhaust a two-write advance.
        if (
          prior &&
          newPlan(read, prior) &&
          read.revision > prior.revision &&
          (prior.head === read.head ||
            (!prior.enabled &&
              prior.proposal === null &&
              read.revision === prior.revision + 2))
        )
          next.publication = key;
        next.seen = new Set(next.seen).add(identity);
      }
    }
  }
  return next;
}

// An explicit operation carries its own starting GET; it does not transplant
// the previous reader's passive baseline into the destination reader.
type Origin = {
  view: View;
  interval: number;
  faults: number;
  state: CadenceConversation;
  leaf: string | null;
};
export function planOrigin(
  watch: Observation,
  view: View,
  state: CadenceConversation | undefined,
  leaf: string | null,
  explicitValidation = false,
): Origin | undefined {
  const { sample, last } = watch;
  if (
    !state ||
    !watch.view ||
    !sameInterval(watch.view, view) ||
    !watching(view) ||
    view.allocation?.aborted ||
    !sample?.observed ||
    sample.failed ||
    (!explicitValidation && (watch.fence || last !== state)) ||
    sample.leaf !== leaf ||
    state.id !== view.location.id
  )
    return;
  return {
    view: watch.view,
    interval: watch.interval,
    faults: watch.faults,
    state,
    leaf,
  };
}

// Called at the handoff, with the ticket actually returned to this caller.
// Without that proof only the original observation interval can be used.
export function planDestination(
  watch: Observation,
  origin: Origin,
  ticket: Attachment | undefined,
) {
  const view = watch.view;
  if (
    !view ||
    !watching(view) ||
    view.allocation?.aborted ||
    watch.sample?.failed ||
    origin.view.location !== view.location ||
    origin.faults !== watch.faults
  )
    return;
  if (
    ticket &&
    (ticket.allocation !== view.allocation || ticket.epoch !== view.epoch)
  )
    return;
  if (origin.interval === watch.interval) return watch.interval;
  if (
    ticket?.allocation &&
    ticket.allocation !== origin.view.allocation &&
    ticket.epoch &&
    view.version !== undefined
  )
    return watch.interval;
}

export type CadenceSend = Pick<
  Extract<PendingSend["command"], { kind: "cadence-send" }>,
  "commandId" | "conversationId" | "head" | "revision"
>;
export type SendPresentation = {
  prepared(ticket?: Attachment): void;
  dispatched(command: CadenceSend, epoch: string): void;
  receipt(accepted: boolean): void;
};
type Send = {
  turn: string;
  source: Origin;
  destination: number;
  accepted: boolean;
  presented?: string;
};
type Validation = {
  operation: symbol;
  destination: number;
  source: CadenceConversation;
  result: CadenceConversation;
  intent: number;
  open: boolean;
};
type Choice = {
  key: string;
  binding: string;
  open: boolean;
  published: boolean;
};
type Display = {
  watch: Observation;
  choice?: Choice;
  intent: number;
  manual?: Choice;
  send?: Send;
  validating?: symbol;
  validation?: Validation;
};
type Event =
  | { type: "sample"; sample: Sample }
  | { type: "toggle"; choice: Choice }
  | { type: "reset" }
  | {
      type: "dispatched";
      command: CadenceSend;
      source: Origin;
      destination: number;
      epoch: string;
    }
  | { type: "receipt"; turn: string; accepted: boolean }
  | { type: "validating"; operation: symbol }
  | { type: "validated"; validation: Validation };
export const initialDisplay: Display = { watch: empty, intent: 0 };

function contradictsSend(read: CadenceConversation, { source, turn }: Send) {
  const base = source.state;
  if (read.revision < base.revision) return true;
  if (read.revision === base.revision)
    return (
      read.head !== base.head ||
      read.enabled !== base.enabled ||
      planKey(read) !== planKey(base)
    );
  if (read.head !== turn || !read.enabled) return true;
  // Entry can keep or clear A, never introduce B. Don't mistake a later
  // revision bump of an already contradictory entry snapshot for a publish.
  return (
    read.revision === base.revision + 1 &&
    !!read.proposal &&
    (read.proposal.id !== base.proposal?.id ||
      read.proposal.digest !== base.proposal?.digest)
  );
}
function matchesValidation(
  read: CadenceConversation,
  validation: Validation,
  epoch?: string,
) {
  const { result, source } = validation;
  return (
    !!epoch &&
    read.revision === result.revision &&
    planKey(read) === planKey(result) &&
    read.proposal?.epoch === epoch &&
    result.proposal?.epoch === epoch &&
    read.proposal.revalidatedFrom === source.proposal?.id
  );
}

export function planDisplay(previous: Display, event: Event): Display {
  const next = { ...previous };
  switch (event.type) {
    case "sample":
      next.watch = observe(previous.watch, event.sample);
      if (next.watch.interval !== previous.watch.interval)
        next.choice = undefined;
      break;
    case "toggle":
      return {
        ...next,
        intent: next.intent + 1,
        manual: event.choice,
        choice: event.choice,
      };
    case "reset":
      // Successful Send follows latest too. Retire its old review binding,
      // not a publication (or a still-pending receipt/GET) on this path.
      if (
        !next.choice?.published &&
        next.choice?.key !== next.watch.publication &&
        !(next.send && next.watch.last?.head === next.send.turn)
      )
        next.choice = undefined;
      next.validating = undefined;
      next.validation = undefined;
      break;
    case "dispatched": {
      const { command, source, destination, epoch } = event;
      const { view, sample } = next.watch;
      if (
        destination !== next.watch.interval ||
        !view ||
        !watching(view) ||
        view.allocation?.aborted ||
        epoch !== view.epoch ||
        command.head !== source.leaf ||
        command.conversationId !== source.state.id ||
        command.revision !== source.state.revision ||
        (next.watch.last && next.watch.last.revision > source.state.revision) ||
        (sample?.observed && sample.leaf !== command.head)
      )
        return previous;
      next.send = {
        turn: command.commandId,
        source,
        destination,
        accepted: false,
      };
      break;
    }
    case "receipt":
      if (next.send?.turn !== event.turn) return previous;
      next.send = event.accepted ? { ...next.send, accepted: true } : undefined;
      break;
    case "validating":
      return { ...next, validating: event.operation, validation: undefined };
    case "validated":
      if (next.validating !== event.validation.operation) return previous;
      next.validating = undefined;
      next.validation = event.validation;
      break;
  }
  const { watch } = next;
  const { sample, last } = watch;
  if (!sample) return next;
  const { key, binding, live, running } = sample;
  // A receipt can arrive while a routine refresh is in flight. The last
  // successful GET in this interval still counts if it is what is displayed.
  const read = !watch.fence && !sample.failed ? last : undefined;
  if (
    next.choice?.published &&
    (next.choice.key !== key || (live && live !== last?.head))
  )
    next.choice = undefined;
  // The certificate may reach a retained presentation after other evidence.
  // Consume that publication too; a later read gap must not reopen the drawer.
  if (read && planKey(read) === key && designProposal(read)) {
    if (next.choice?.published && next.choice.key === key)
      next.choice = undefined;
    if (watch.publication === key)
      next.watch = { ...watch, publication: undefined };
    if (next.send?.turn === read.head) next.send = undefined;
    if (next.validation && planKey(next.validation.result) === key)
      next.validation = undefined;
    return next;
  }
  let published =
    !!key && watch.publication === key && watch.live === last?.head;
  const send = next.send;
  if (send) {
    const base = send.source.state;
    if (
      send.destination !== watch.interval ||
      (live && live !== send.turn) ||
      (read && contradictsSend(read, send))
    )
      next.send = undefined;
    else {
      const accepted =
        send.accepted ||
        live === send.turn ||
        sample.ownerAccepted === send.turn;
      next.send = { ...send, accepted };
      // Acceptance at exactly r consumed the entry write. A different current
      // proposal on T at r+2 or later cannot have been inherited at r.
      if (
        accepted &&
        send.presented !== key &&
        read &&
        read.head === send.turn &&
        read.revision >= base.revision + 2 &&
        newPlan(read, base) &&
        read.proposal?.epoch === watch.view?.epoch &&
        planKey(read) === key
      )
        published = true;
    }
  }
  if (published && sample.observed && (!running || live === last?.head)) {
    next.choice = {
      key,
      binding,
      open: next.choice?.key !== key || next.choice.open,
      published: true,
    };
    next.watch = { ...watch, publication: undefined };
    if (next.send && next.send.turn === last?.head)
      next.send = { ...next.send, presented: key };
  } else if (
    next.choice?.published &&
    next.choice.open &&
    next.choice.key === key
  )
    next.choice = { ...next.choice, binding };

  const validation = next.validation;
  if (validation) {
    if (validation.destination !== watch.interval) next.validation = undefined;
    else if (read && read.revision > validation.source.revision) {
      const open =
        validation.intent === next.intent
          ? validation.open
          : next.manual?.key === planKey(validation.source) && next.manual.open;
      if (
        open &&
        planKey(read) === key &&
        matchesValidation(read, validation, watch.view?.epoch)
      )
        next.choice = { key, binding, open: true, published: false };
      next.validation = undefined;
    }
  }
  return next;
}
