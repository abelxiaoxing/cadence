/** Reads one conversation (a Pi session) for display: a small head poll, every
 * shown turn of the branch once, and only an unsettled or growing turn again.
 * Earlier turns load on request, a few at a time or back to a named turn. It
 * follows the session's current leaf unless a branch is chosen. */
import { abortScope } from "../../../src/abort-scope.ts";
import type {
  ChatAttempt,
  ChatCache,
  ChatContext,
  ChatImage,
  ChatPending,
  ChatStatus,
  ChatStep,
  ChatSummary,
  ChatTurnHeader,
  WorkbenchRead,
  WorkbenchResult,
} from "../../../src/service/contracts/workbench.ts";
import { STEP_READ } from "../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../src/service-client.ts";
import type { ConversationLiveFrame } from "../../../src/service-wire.ts";
import { MESSAGE_PART_UNITS } from "../../../src/worker-public.ts";
import {
  type CachedConversationEntry,
  type CachedTurnData,
  toCachedTurns,
} from "./conversation-cache";
import { messageDigest } from "./conversation-send";
import { readImage } from "./images";
import { onPageVisible, pageHidden } from "./visibility";

/** A turn as the transcript renders it. */
export interface TurnSource {
  /** Rendering identity, not the turn id used for reads or Send anchors. */
  renderId?: string;
  image?(image: ChatImage, signal: AbortSignal): Promise<Blob>;
  header: ChatTurnHeader;
  steps: readonly ChatStep[];
  /** A step's full recorded item: its arguments, output and whole text. */
  detail(
    step: number,
    parts: number,
    signal: AbortSignal,
  ): Promise<{ text: string; args: string }>;
}
export interface LoadedTurn extends TurnSource {
  ordinal: number;
}
/** Local identity for one uninterrupted ready attachment (never sent on reads). */
export interface ReadAttachment {
  readonly epoch: string;
  readonly attachmentVersion: number;
}
export interface ConversationView {
  /** Attachment at the start of the last complete sync; null for history only. */
  observation: ReadAttachment | null;
  /** True while displaying an in-memory cached snapshot before this reader's
   * first authoritative server head sync settles. Display-only: never grants
   * headObserved, canSend, actionsReady or approval authority. */
  cached?: boolean;
  /** Undefined until the first observation; null for a conversation not started. */
  summary: ChatSummary | null | undefined;
  /** The branch shown, by its last entry; a message sent now continues it. */
  leaf: string | null;
  /** A branch was chosen instead of following the session's current leaf. */
  pinned: boolean;
  /** Leaves in the session tree: more than one means it has branches. */
  branches: number;
  /** Workflows the terminal started in this session. */
  runs: string[];
  /** A browser message that left nothing in the session, after this branch. */
  attempt: ChatAttempt | null;
  /** Messages sent into the reply in progress that wait for delivery. */
  pending: ChatPending[];
  /** Messages the branch's last reply ended without delivering. */
  undelivered: ChatAttempt[];
  commands: string[];
  /** The branch's context size as of its last completed model response;
   * absent when the head read states none. */
  context?: ChatContext;
  /** The whole session's input tokens by cache use; absent when the head
   * read states none. The same for every branch of the session. */
  cache?: ChatCache;
  /** Turns the branch has. */
  count: number;
  /** Shown turns, oldest first: the most recent ones without gaps. */
  turns: LoadedTurn[];
  /** Older turns exist beyond the shown ones. */
  earlier: boolean;
  loadingEarlier: boolean;
  error: string;
}
/** Older histories keep their recorded identity, without invented capture links. */
export const stepIdentity = (step: ChatStep): string =>
  step.renderId ?? `legacy:${step.id}`;

/** Reuse only the very same identified, unchanged step. Equal text in different
 * messages is legitimate content, not evidence of a handoff. */
export function reconcileSteps(
  prior: readonly ChatStep[],
  next: readonly ChatStep[],
): ChatStep[] {
  const known = new Map(prior.map((step) => [stepIdentity(step), step]));
  const seen = new Set<string>();
  return next.map((step) => {
    const id = stepIdentity(step);
    if (seen.has(id)) throw new ReadError("stale");
    seen.add(id);
    const old = known.get(id);
    if (!old || old === step) return step;
    return JSON.stringify(old) === JSON.stringify(step) ? old : step;
  });
}

export const INITIAL_TURNS = 2;
export const EARLIER_TURNS = 3;
export const CHAT_INITIAL_TURNS = 6;
export const CHAT_EARLIER_TURNS = 6;
export const LIVE_MS = 1000;
export const IDLE_MS = 10000;
export const STREAM_RECONCILE_MS = 30000;

export interface ConversationReaderOptions {
  initialTurns?: number;
  earlierTurns?: number;
  /** Pure cached display snapshot hydrated with this reader's own closures. */
  initial?: CachedConversationEntry;
  /** Invoked after each authoritative server sync (never for cached snapshots). */
  onSynced?(snapshot: {
    leaf: string | null;
    pinned: string | null;
    summary: ChatSummary | null;
    branches: number;
    runs: string[];
    count: number;
    first: number | null;
    turns: CachedTurnData[];
    context?: ChatContext;
    cache?: ChatCache;
  }): void;
}
// Reads in flight per conversation: a large turn or output never floods the
// owner or a gateway's request bound.
const READS = 4;

export const unsettled = (status: ChatStatus | undefined) =>
  status === "starting" || status === "queued" || status === "running";
class ReadError extends Error {}

export class ConversationReader {
  private summary: ChatSummary | null | undefined = undefined;
  private leaf: string | null = null;
  private pinned: string | null = null;
  private branches = 0;
  private runs: string[] = [];
  private attempt: ChatAttempt | null = null;
  private pending: ChatPending[] = [];
  private undelivered: ChatAttempt[] = [];
  private commands: string[] = [];
  private context: ChatContext | undefined;
  private cache: ChatCache | undefined;
  private count = 0;
  private first: number | null = null;
  /** The oldest turn a chosen branch opens at, until its head is read. */
  private opening: number | null = null;
  private readonly turns = new Map<number, LoadedTurn>();
  private readonly imageReaders = new Map<
    string,
    NonNullable<TurnSource["image"]>
  >();
  private error = "";
  private cached = false;
  private loadingEarlier = false;
  private readonly initialTurns: number;
  private readonly earlierTurns: number;
  private readonly onSynced?: ConversationReaderOptions["onSynced"];
  private inFlight?: AbortController;
  private attachment: ReadAttachment | null = null;
  private observation: ReadAttachment | null = null;
  private again = false;
  private closed = false;
  private active = false;
  private paused = false;
  private streamConnected = false;
  private publishRaf: number | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly stopVisible: () => void;
  private selection = new AbortController();
  private reads = 0;
  private readonly queue: (() => void)[] = [];
  private snapshot: ConversationView;
  private snapshotMeta = "";
  constructor(
    private readonly client: Pick<ServiceClient, "workbenchRead">,
    private readonly id: string,
    private readonly notify: () => void,
    options?: ConversationReaderOptions,
  ) {
    this.initialTurns = options?.initialTurns ?? INITIAL_TURNS;
    this.earlierTurns = options?.earlierTurns ?? EARLIER_TURNS;
    this.onSynced = options?.onSynced;
    if (options?.initial) this.hydrate(options.initial);
    this.snapshot = this.compose();
    this.snapshotMeta = this.viewMeta(this.snapshot);
    this.stopVisible = onPageVisible(() => {
      if (!this.paused || this.closed || !this.active) return;
      this.paused = false;
      void this.tick();
    });
  }
  /** Hydrate pure cached data using THIS reader instance's own detail/image
   * closures (never borrowing an aborted reader's closures) and mark `cached`. */
  private hydrate(entry: CachedConversationEntry): void {
    this.summary = entry.summary;
    this.leaf = entry.leaf;
    this.pinned = entry.pinned ? entry.leaf : null;
    this.branches = entry.branches;
    this.runs = entry.runs;
    this.count = entry.count;
    this.first = entry.first;
    this.context = entry.context;
    this.cache = entry.cache;
    this.observation = null;
    this.cached = true;
    this.turns.clear();
    for (const data of entry.turns) {
      this.turns.set(data.ordinal, {
        ordinal: data.ordinal,
        renderId: data.renderId ?? data.header.id,
        header: data.header,
        steps: data.steps,
        detail: this.detail(
          entry.leaf,
          data.header.id,
          data.steps,
          this.selection.signal,
        ),
        image: this.imageReader(entry.leaf, this.selection.signal),
      });
    }
  }
  view(): ConversationView {
    return this.snapshot;
  }
  /** History can be read without a ready attachment. On replacement, start
   * a readonly pass even if a retired transport request has yet to return. */
  setActive(active: boolean, attachment: ReadAttachment | null = null): void {
    if (this.active === active && this.attachment === attachment) return;
    this.retireSync();
    this.active = active;
    this.attachment = attachment;
    if (this.observation) {
      this.observation = null;
      this.publish();
    }
    if (active) void this.tick();
  }
  private retireSync(): void {
    clearTimeout(this.timer);
    this.paused = false;
    this.inFlight?.abort();
    this.inFlight = undefined;
    this.again = false;
  }
  close(): void {
    this.closed = true;
    this.stopVisible();
    this.retireSync();
    const cancelRaf = (
      globalThis as { cancelAnimationFrame?: (id: number) => void }
    ).cancelAnimationFrame;
    if (this.publishRaf !== null && typeof cancelRaf === "function") {
      cancelRaf(this.publishRaf);
      this.publishRaf = null;
    }
    this.selection.abort();
  }
  /** Toggle WS event-driven acceleration: backs off timer polling to 30s while
   * connected, and resumes immediate live polling if the stream drops. */
  setStreamConnected(connected: boolean): void {
    if (this.closed || this.streamConnected === connected) return;
    this.streamConnected = connected;
    if (!this.active || this.inFlight) return;
    if (!connected && this.isLive()) {
      clearTimeout(this.timer);
      this.timer = undefined;
      void this.tick();
    } else if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.tick(), this.pollDelay());
    }
  }
  /** Apply an owner-pushed bounded tail-step snapshot (already secondary-redacted
   * and clipped to STEP_TEXT_BYTES). Any structural mismatch falls back to
   * authoritative HTTP sync(). Notifications coalesce via requestAnimationFrame. */
  applyLive(frame: ConversationLiveFrame): void {
    if (this.closed || !this.active || frame.conversationId !== this.id) return;
    if (this.attachment && this.attachment.epoch !== frame.epoch) return;
    if (this.pinned !== null && this.pinned !== frame.leaf) return;
    const existing = this.turns.get(frame.ordinal);
    const current = existing?.header.capture;
    const incoming = frame.header.capture;
    // HTTP and WS observe the same worker sequence. HTTP wins ties: it
    // can see a newer durable Pi projection even without another chunk.
    if (
      current &&
      current.commandId === frame.commandId &&
      (!incoming || incoming.sequence <= current.sequence)
    )
      return;
    const sameTurn =
      !!existing &&
      (existing.header.id === frame.header.id ||
        (existing.header.id === frame.commandId &&
          unsettled(existing.header.status)));
    if (
      !existing ||
      !sameTurn ||
      (current && current.commandId !== frame.commandId) ||
      frame.ordinal !== this.count - 1 ||
      this.leaf !== frame.leaf ||
      frame.start > existing.steps.length ||
      frame.start + frame.steps.length !== frame.header.steps
    ) {
      this.refresh();
      return;
    }
    // A queued stream frame cannot reopen an already settled turn.
    if (!unsettled(existing.header.status)) return;
    // Without an ordering token, don't truncate an observed suffix or
    // replay an earlier prefix of the same step. A newer capture can
    // legitimately replace a snapshot (including with shorter content).
    if (
      !incoming &&
      (frame.header.steps < existing.steps.length ||
        frame.steps.some((step, index) => {
          const old = existing.steps[frame.start + index];
          return (
            old &&
            old.text.length > step.text.length &&
            stepIdentity(old) === stepIdentity(step) &&
            old.text.startsWith(step.text)
          );
        }))
    )
      return;
    const merged = [...existing.steps.slice(0, frame.start), ...frame.steps];
    let nextSteps: ChatStep[];
    try {
      nextSteps = reconcileSteps(existing.steps, merged);
    } catch {
      this.refresh();
      return;
    }
    const unchanged =
      JSON.stringify(existing.header) === JSON.stringify(frame.header) &&
      existing.steps.length === nextSteps.length &&
      nextSteps.every((step, i) => step === existing.steps[i]);
    if (unchanged) return;
    this.turns.set(frame.ordinal, {
      ...existing,
      renderId:
        nextSteps.find((step) => step.role === "user")?.renderId ??
        existing.renderId,
      header: frame.header,
      steps: nextSteps,
      detail: this.detail(
        this.leaf,
        frame.header.id,
        nextSteps,
        this.selection.signal,
      ),
    });
    if (this.summary && this.summary.status !== frame.header.status)
      this.summary = { ...this.summary, status: frame.header.status };
    this.schedulePublish();
  }
  private schedulePublish(): void {
    const raf = (
      globalThis as { requestAnimationFrame?: (cb: () => void) => number }
    ).requestAnimationFrame;
    if (typeof raf !== "function") {
      this.publish();
      return;
    }
    if (this.publishRaf !== null) return;
    this.publishRaf = raf(() => {
      this.publishRaf = null;
      if (!this.closed) this.publish();
    });
  }
  private isLive(): boolean {
    return (
      this.error === "stale" ||
      unsettled(this.summary?.status) ||
      [...this.turns.values()].some((turn) => unsettled(turn.header.status))
    );
  }
  private pollDelay(): number {
    if (this.error === "stale") return LIVE_MS;
    if (this.streamConnected) return STREAM_RECONCILE_MS;
    return this.isLive() ? LIVE_MS : IDLE_MS;
  }
  /** Observe now, e.g. after a send. Readonly; it never replays a command. */
  refresh = (): void => {
    void this.tick();
  };
  /** Show the branch that ends at `leaf`; null follows the current leaf again.
   * `first` names the oldest turn to show at once, for a branch chosen at one
   * of its messages rather than at its end. */
  choose = (leaf: string | null, first?: number): void => {
    if (this.closed) return;
    if (this.pinned === leaf) {
      if (first !== undefined) this.showFrom(first);
      return;
    }
    // Navigation retires reads, never an admitted Send or owner operation.
    // A retained summary is not a fresh observation of the selected branch.
    this.retireSync();
    this.selection.abort();
    this.selection = new AbortController();
    this.observation = null;
    this.cached = false;
    this.pinned = leaf;
    this.summary = undefined;
    this.context = undefined;
    this.pending = [];
    this.undelivered = [];
    this.error = "";
    this.forget();
    this.opening = first === undefined ? null : Math.max(0, first);
    this.publish();
    void this.tick();
  };
  private forget(): void {
    this.turns.clear();
    this.imageReaders.clear();
    this.first = null;
    this.count = 0;
  }
  loadEarlier = (): void => {
    if (this.closed || this.loadingEarlier || !this.first) return;
    this.first = Math.max(0, this.first - this.earlierTurns);
    this.loadingEarlier = true;
    this.publish();
    void this.tick();
  };
  /** Show every turn from `ordinal` on: a jump to a turn not loaded yet. The
   * shown turns stay gap-free, so each turn in between is read too. */
  showFrom = (ordinal: number): void => {
    if (this.closed) return;
    if (this.first === null) {
      // Nothing is shown yet: the head read under way opens there.
      this.opening = Math.max(0, ordinal);
      return;
    }
    if (ordinal >= this.first) return;
    this.first = Math.max(0, ordinal);
    this.loadingEarlier = true;
    this.publish();
    void this.tick();
  };
  private viewMeta(view: ConversationView): string {
    return JSON.stringify([
      view.cached ?? false,
      view.summary === undefined ? "u" : view.summary,
      view.leaf,
      view.pinned,
      view.branches,
      view.runs,
      view.attempt,
      view.pending,
      view.undelivered,
      view.commands,
      view.context ?? null,
      view.cache ?? null,
      view.count,
      view.earlier,
      view.loadingEarlier,
      view.error,
    ]);
  }
  private publish(): void {
    if (this.closed) return;
    const next = this.compose();
    const meta = this.viewMeta(next);
    const prev = this.snapshot;
    if (
      prev.turns.length === next.turns.length &&
      prev.turns.every((turn, index) => turn === next.turns[index])
    ) {
      if (prev.observation === next.observation && this.snapshotMeta === meta)
        return;
      next.turns = prev.turns;
    }
    this.snapshot = next;
    this.snapshotMeta = meta;
    this.notify();
  }
  private compose(): ConversationView {
    // The newest loaded turns without a gap: a turn still loading (a new one,
    // or an earlier one) never hides those already shown.
    const turns: LoadedTurn[] = [];
    let o = this.count - 1;
    while (o >= 0 && !this.turns.has(o)) o--;
    for (; o >= (this.first ?? this.count); o--) {
      const turn = this.turns.get(o);
      if (!turn) break;
      turns.push(turn);
    }
    turns.reverse();
    return {
      observation: this.observation,
      ...(this.cached ? { cached: true } : {}),
      summary: this.summary,
      leaf: this.leaf,
      pinned: this.pinned !== null,
      branches: this.branches,
      runs: this.runs,
      attempt: this.attempt,
      pending: this.pending,
      undelivered: this.undelivered,
      commands: this.commands,
      ...(this.context ? { context: this.context } : {}),
      ...(this.cache ? { cache: this.cache } : {}),
      count: this.count,
      turns,
      earlier: (turns[0]?.ordinal ?? this.count) > 0,
      loadingEarlier: this.loadingEarlier,
      error: this.error,
    };
  }
  private async tick(): Promise<void> {
    if (this.closed || !this.active) return;
    if (this.inFlight) {
      this.again = true;
      return;
    }
    const pass = new AbortController();
    this.inFlight = pass;
    clearTimeout(this.timer);
    const earlier = this.loadingEarlier;
    try {
      await this.sync(pass.signal, this.attachment);
    } catch (error) {
      if (pass.signal.aborted) return;
      pass.abort(); // A failed page retires any sibling reads of this pass.
      this.observation = null;
      this.error = error instanceof ReadError ? error.message : "unavailable";
    }
    if (this.inFlight !== pass) return;
    this.inFlight = undefined;
    // A request made meanwhile is served by the pass that follows.
    if (earlier && !this.again) this.loadingEarlier = false;
    this.publish();
    if (this.again) {
      this.again = false;
      void this.tick();
      return;
    }
    if (!this.active) return;
    if (pageHidden()) this.paused = true;
    else this.timer = setTimeout(() => void this.tick(), this.pollDelay());
  }
  private async sync(
    signal: AbortSignal,
    attachment: ReadAttachment | null,
  ): Promise<void> {
    const pinned = this.pinned;
    // Keep the initial tail for handoffs and reads without capture order.
    const tail = this.turns.get(this.count - 1);
    const head = await this.read(
      {
        kind: "conversation",
        id: this.id,
        leaf: pinned,
        known: this.leaf,
      },
      signal,
    );
    if (signal.aborted) return;
    if (head.kind !== "conversation") throw new ReadError("invalid");
    // Build a complete observation off-screen. A terminal head cannot publish
    // beside the previous live body, nor can half of a paged turn leak out.
    const reset = !head.continues || head.turns < this.count;
    const grown = head.leaf !== this.leaf ? this.count - 1 : this.count;
    const newest = Math.max(0, head.turns - this.initialTurns);
    const first = Math.min(
      (reset ? null : this.first) ?? this.opening ?? newest,
      newest,
    );
    const wanted: Promise<LoadedTurn>[] = [];
    for (let o = first; o < head.turns; o++) {
      let turn: LoadedTurn | undefined;
      if (!reset) turn = o === tail?.ordinal ? tail : this.turns.get(o);
      if (
        !turn ||
        o >= grown ||
        (attachment !== this.observation && o === head.turns - 1) ||
        turn.header.stable < turn.header.steps ||
        unsettled(turn.header.status)
      )
        wanted.push(this.load(o, head.leaf, signal, turn));
    }
    const loaded = await Promise.all(wanted);
    for (const item of [head.attempt, ...(head.undelivered ?? [])]) {
      if (!item?.textRef) continue;
      const prior = [this.attempt, ...this.undelivered].find(
        (p) =>
          p?.commandId === item.commandId &&
          p?.textRef?.sha256 === item.textRef?.sha256,
      );
      if (signal.aborted) return;
      item.text = prior?.text ?? (await this.readAttempt(item, signal));
    }
    if (signal.aborted) return;
    // Keep pagination and head metadata moving even under continuous pushes.
    // A different branch, a new turn or a settled HTTP body still wins.
    let summary = head.summary;
    const latest = loaded.at(-1);
    const live = this.turns.get(head.turns - 1);
    if (
      !reset &&
      head.leaf === this.leaf &&
      tail &&
      live &&
      tail.ordinal === live.ordinal &&
      latest?.ordinal === live.ordinal
    ) {
      const current = live.header.capture;
      const incoming = latest.header.capture;
      const crossed = live !== tail;
      const sameTail =
        current && incoming
          ? current.commandId === incoming.commandId
          : latest.header.id === tail.header.id ||
            latest.header.id === live.header.id ||
            (live.renderId !== undefined && latest.renderId === live.renderId);
      const older =
        current && incoming ? incoming.sequence < current.sequence : crossed;
      if (sameTail && (older || crossed)) {
        const winner = older && unsettled(latest.header.status) ? live : latest;
        loaded[loaded.length - 1] = winner;
        if (summary && summary.status !== winner.header.status)
          summary = { ...summary, status: winner.header.status };
      }
    }
    if (reset) this.forget();
    this.leaf = head.leaf;
    this.branches = head.branches;
    // Run discovery drives the workflow watch and the shell's agent dock.
    // A fresh head during streaming need not invalidate either projection.
    if (
      head.runs.length !== this.runs.length ||
      head.runs.some((id, index) => id !== this.runs[index])
    )
      this.runs = head.runs;
    this.attempt = head.attempt;
    this.pending = head.pending ?? [];
    this.undelivered = head.undelivered ?? [];
    this.commands = head.commands ?? [];
    this.context = head.context;
    this.cache = head.cache;
    this.summary = summary;
    this.observation = attachment;
    this.cached = false;
    this.error = "";
    this.count = head.turns;
    // A load-earlier request made during this read still wins.
    this.first = Math.min(first, this.first ?? first);
    this.opening = null;
    for (const turn of loaded) this.turns.set(turn.ordinal, turn);
    if (this.onSynced && this.summary !== undefined) {
      const composed = this.compose();
      this.onSynced({
        leaf: this.leaf,
        pinned: this.pinned,
        summary: this.summary,
        branches: this.branches,
        runs: this.runs,
        count: this.count,
        first: this.first,
        turns: toCachedTurns(composed.turns),
        ...(this.context ? { context: this.context } : {}),
        ...(this.cache ? { cache: this.cache } : {}),
      });
    }
  }
  private async readAttempt(item: ChatAttempt, signal: AbortSignal) {
    if (!item.textRef) return item.text;
    const { sha256, bytes } = item.textRef;
    let text = "";
    for (;;) {
      const part = await this.read(
        {
          kind: "conversation-text",
          id: this.id,
          commandId: item.commandId,
          sha256,
          offset: text.length,
        },
        signal,
      );
      if (part.kind !== "conversation-text") throw new ReadError("invalid");
      text += part.data;
      if (part.next === null) break;
      if (
        part.next !== text.length ||
        text.length >= bytes ||
        part.data.length < MESSAGE_PART_UNITS - 1
      )
        throw new ReadError("invalid");
    }
    const digest = await messageDigest(text);
    if (
      digest.bytes !== bytes ||
      digest.sha256 !== sha256 ||
      !text.startsWith(item.text)
    )
      throw new ReadError("stale");
    return text;
  }
  private async load(
    ordinal: number,
    leaf: string | null,
    signal: AbortSignal,
    prior?: LoadedTurn,
  ): Promise<LoadedTurn> {
    const latest = await this.turnRead(ordinal, null, leaf, signal);
    const header = latest.turn;
    const steps: (ChatStep | undefined)[] = Array.from({
      length: header.steps,
    });
    // Leading stable steps never change; an unsettled turn re-reads the rest.
    const kept =
      prior?.header.id === header.id
        ? Math.min(prior.header.stable, header.stable, latest.start)
        : 0;
    for (let i = 0; i < kept; i++) steps[i] = prior?.steps[i];
    latest.steps.forEach((step, i) => {
      const at = latest.start + i;
      // A stable-prefix contract violation cannot silently splice two lists.
      if (
        prior?.header.id === header.id &&
        at < Math.min(prior.header.stable, header.stable) &&
        stepIdentity(prior.steps[at]) !== stepIdentity(step)
      )
        throw new ReadError("stale");
      steps[at] = step;
    });
    const ends: number[] = [];
    for (let end = latest.start; end > kept; end -= STEP_READ) ends.push(end);
    for (const range of await Promise.all(
      ends.map((end) => this.turnRead(ordinal, end, leaf, signal)),
    )) {
      // A chunk can advance the capture while we fetch an immutable prefix.
      // Only those pages may differ in sequence; never splice mutable bodies.
      const page = range.turn;
      const stablePage =
        page.capture &&
        header.capture &&
        page.capture.commandId === header.capture.commandId &&
        page.capture.sequence !== header.capture.sequence &&
        range.start + range.steps.length <= header.stable;
      const comparable = stablePage
        ? { ...page, capture: header.capture }
        : page;
      if (JSON.stringify(comparable) !== JSON.stringify(header))
        throw new ReadError("stale");
      range.steps.forEach((step, i) => {
        const at = range.start + i;
        if (at >= kept && at < latest.start) steps[at] = step;
      });
    }
    if (signal.aborted || steps.includes(undefined))
      throw new ReadError("stale");
    const next = reconcileSteps(prior?.steps ?? [], steps as ChatStep[]);
    if (
      prior &&
      prior.image === this.imageReader(leaf, this.selection.signal) &&
      JSON.stringify(prior.header) === JSON.stringify(header) &&
      prior.steps.length === next.length &&
      next.every((step, i) => step === prior.steps[i])
    )
      return prior;
    return {
      ordinal,
      renderId:
        next.find((step) => step.role === "user")?.renderId ?? header.id,
      header,
      steps: next,
      detail: this.detail(leaf, header.id, next, this.selection.signal),
      image: this.imageReader(leaf, this.selection.signal),
    };
  }
  private async turnRead(
    ordinal: number,
    before: number | null,
    leaf: string | null,
    signal: AbortSignal,
  ) {
    const value = await this.read(
      {
        kind: "conversation-turn",
        id: this.id,
        leaf,
        ordinal,
        before,
      },
      signal,
    );
    if (
      value.kind !== "conversation-turn" ||
      value.ordinal !== ordinal ||
      value.leaf !== leaf
    )
      throw new ReadError("invalid");
    return value;
  }
  private imageReader(
    leaf: string | null,
    selection: AbortSignal,
  ): NonNullable<TurnSource["image"]> {
    const key = leaf ?? "";
    let reader = this.imageReaders.get(key);
    if (!reader) {
      reader = async (image, signal) => {
        const scope = abortScope([selection, signal]);
        try {
          return await readImage(image, (offset) =>
            this.read(
              {
                kind: "conversation-image",
                id: this.id,
                leaf,
                ...(image.live ? { live: true } : {}),
                entry: image.entry,
                index: image.index,
                offset,
              },
              scope.signal,
            ),
          );
        } finally {
          scope.dispose();
        }
      };
      this.imageReaders.set(key, reader);
    }
    return reader;
  }
  private detail(
    leaf: string | null,
    turnId: string,
    steps: readonly ChatStep[],
    selection: AbortSignal,
  ): TurnSource["detail"] {
    return async (step, parts, signal) => {
      const expected = steps[step];
      if (!expected) throw new ReadError("stale");
      const items = await Promise.all(
        Array.from({ length: parts }, async (_, part) => {
          // Each parallel read keeps its own lifetime: Promise.all may
          // reject while siblings are still waiting or reading their body.
          const scope = abortScope([selection, signal]);
          try {
            const value = await this.read(
              {
                kind: "conversation-step",
                id: this.id,
                leaf,
                turnId,
                step,
                part,
              },
              scope.signal,
            );
            if (
              value.kind !== "conversation-step" ||
              value.part !== part ||
              value.conversationId !== this.id ||
              value.leaf !== leaf ||
              value.turnId !== turnId ||
              value.step !== step
            )
              throw new ReadError("invalid");
            if (
              (expected.renderId &&
                value.item.renderId !== expected.renderId) ||
              (expected.version && value.item.version !== expected.version)
            )
              throw new ReadError("stale");
            return value.item;
          } finally {
            scope.dispose();
          }
        }),
      );
      return {
        text: items.map((item) => item.text).join(""),
        args: items.map((item) => item.args).join(""),
      };
    };
  }
  private async read(
    request: WorkbenchRead,
    signal: AbortSignal,
  ): Promise<WorkbenchResult> {
    if (this.reads >= READS)
      await new Promise<void>((resolve) => this.queue.push(resolve));
    this.reads++;
    try {
      if (this.closed || signal.aborted) throw new ReadError("stale");
      const reply = await this.client.workbenchRead(request, signal);
      if (this.closed || signal.aborted) throw new ReadError("stale");
      if (reply.kind === "error") throw new ReadError(reply.error.code);
      return reply.value;
    } finally {
      this.reads--;
      this.queue.shift()?.();
    }
  }
}
