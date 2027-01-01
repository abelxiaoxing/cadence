/** Persistent, branch-aware conversation mode. No execution owner lives in Pi. */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type MessageStartEvent,
  resizeImage,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import { type TSchema, Type } from "typebox";
import { CADENCE_INSTRUCTIONS as INSTRUCTIONS } from "./cadence-instructions.ts";
import {
  liveFileKey,
  type SessionFileProof,
  sessionFileSource,
  witnessFirstAppend,
  writtenMessage,
} from "./conversation-identity.ts";
import {
  buildCoordinatorContext,
  inlineContinuation,
  observeCheckoutSummary,
} from "./coordinator-context.ts";
import {
  bindSubmittedDesignForDelivery,
  normalizeDeliverArguments,
} from "./coordinator-deliver-normalize.ts";
import {
  CoordinatorGuard,
  loopNotice,
  statusToolInput,
  stepToolInput,
} from "./coordinator-status.ts";
import {
  AMEND_EPIC_PARAMETERS,
  DESIGN_PARAMETERS,
  deliverParameters,
  KNOWLEDGE_PARAMETERS,
  knowledgeToolInput,
  PREFER_STRICT,
  prepareAmendEpicArguments,
  preparePlanArguments,
  prepareResearchArguments,
  RESEARCH_PARAMETERS,
  STATUS_PARAMETERS,
  STEP_PARAMETERS,
} from "./coordinator-tools.ts";
import {
  departure,
  NativeConnection,
  projectStopCommand,
} from "./native-client.ts";
import {
  formatBreakerCliPrompt,
  formatEpicCliSummary,
  formatWaveDagLines,
} from "./native-workflow-summary.ts";
import {
  canonicalJson,
  closed,
  parseWireJson,
} from "./service/contracts/core.ts";
import {
  answerText,
  available,
  clearDesignInvestigations,
  createDesignImageGrant,
  type DesignDraft,
  decodeDesign,
  designImageAuthorizationLine,
  designSummary,
  newDesign,
  normalizeDesignToolInput,
  recommendsDesign,
  reviseDesign,
  selectDesign,
} from "./service/contracts/design.ts";
import {
  catalogOffers,
  decodeSessionId,
  nearestSelectableThinkingLevel,
} from "./service/contracts/models.ts";
import {
  type CadenceConversation,
  type ChatTurn,
  decodeCadenceConversation,
} from "./service/contracts/workbench.ts";
import {
  continuationCandidate,
  hasReviewHistory,
  type ImageGrant,
  INVALID_IMAGE_DIRECTIVE,
  imageModelForSend,
  readableDeliveryRun,
  recordedInvestigations,
  researchInput,
  stepDisplayState,
  WorkflowInputError,
  type WorkflowRequest,
  type WorkflowResponse,
  type WorkflowRun,
  workflowDiagnostics,
  workflowProposalInput,
} from "./service/contracts/workflow.ts";
import { ServiceCoordination } from "./service/coordination.ts";
import { deriveDeliveryRunId } from "./service/private-files.ts";
import { routeTableBrief } from "./service/project-knowledge.ts";
import { projectChecks, projectConfig } from "./service/workflow-derived.ts";
import {
  ContractError,
  decodeId,
  decodeModelSelector,
  type ErrorCode,
  type ModelSelector,
  type PublicError,
  type Reply,
} from "./service-contract.ts";
import { CADENCE_MODE_ENTRY } from "./session-entries.ts";
import { cachedPreviewResize, projectToolImages } from "./tool-image-budget.ts";
import type { ImageModelSelector } from "./worker-public.ts";
import { effectiveWorkspace, resolveWorkspace } from "./workspace.ts";

export { CADENCE_MODE_ENTRY };

const CONTEXT = "cadence-mode-context";
const READY = "cadence-mode-ready";
const READONLY_TOOLS = ["read", "grep", "find", "ls"] as const;
const TOOLS = [
  "cadence_design",
  "cadence_knowledge",
  "cadence_research",
  "cadence_deliver",
  "cadence_amend_epic",
  "cadence_status",
  "cadence_step",
  "cadence_cancel",
  "cadence_model",
];
const RETIRED_TOOLS = ["cadence_plan", "cadence_start"];
const ALL_CADENCE_TOOLS = [...TOOLS, ...RETIRED_TOOLS];
const EXIT_HINT =
  "type `退出 Cadence` or `exit cadence`, or run `/cadence exit`";
/** Native additions to the shared conversation policy. */
const NATIVE =
  "PI TERMINAL: The user leaves Cadence mode by typing 退出 Cadence or exit cadence, or by running /cadence exit; you cannot exit for them, so tell them exactly this when they ask. Workflow subagents appear in Pi's agent panel; cadence_step({ runId, stepId, page?, transcript? }) reads one step's paginated result or transcript. After cadence_deliver starts a run, report the started status and end your turn immediately without polling cadence_status.";
/** An Enter that closes a model-opened confirmation dialog must arrive after
 * the dialog settled and outside bracketed paste. */
export const DIALOG_SETTLE_MS = 250;
/** Each Pi process tells the user once per project about an owner it started. */
const announcedOwners = new Set<string>();
const LIVE_FILE = Symbol.for("@abelxiaoxing/cadence/design-file-pin");
type TrackedManager = ExtensionContext["sessionManager"] & {
  [LIVE_FILE]?: SessionFileProof | null;
};

export interface CadenceModeState {
  design?: DesignDraft;
  enabled: boolean;
  cwd: string;
  runId: string | null;
  previousTools: string[];
}
const idle = (): CadenceModeState => ({
  enabled: false,
  cwd: "",
  runId: null,
  previousTools: [],
});
/** Session restoration restores mode/context, NEVER a pending command or action replay. */
export function restoreCadenceMode(
  entries: readonly { type: string; customType?: string; data?: unknown }[],
  cwd: string,
): CadenceModeState {
  let state = idle();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== CADENCE_MODE_ENTRY)
      continue;
    const v = entry.data as Partial<CadenceModeState> | null;
    if (
      !v ||
      typeof v.enabled !== "boolean" ||
      v.cwd !== cwd ||
      !Array.isArray(v.previousTools) ||
      !v.previousTools.every((s) => typeof s === "string") ||
      !(v.runId === null || typeof v.runId === "string")
    ) {
      state = idle();
      continue;
    }
    let design: DesignDraft | undefined;
    if (v.design) {
      try {
        design = decodeDesign(v.design);
      } catch {
        // Pi retains the original entry. An unreadable draft carries no authority.
      }
    }
    state = {
      ...(design ? { design } : {}),
      enabled: v.enabled,
      cwd,
      runId: v.runId,
      previousTools: v.previousTools.filter(
        (n) => !ALL_CADENCE_TOOLS.includes(n),
      ),
    };
  }
  return state;
}

/** Lightweight dialog-only paste/settle guard so buffered or pasted newlines
 * cannot accidentally confirm a high-impact confirmation dialog (e.g. Cancel
 * or Model switch). Normal user messages and /cadence commands are unrestricted. */
class DialogGuard {
  private pasting = false;
  private dialog: { opened: number; fresh: boolean } | undefined;
  input(data: string, at = Date.now()) {
    if (data.includes("\x1b[200~")) this.pasting = true;
    if (data.includes("\x1b[201~")) {
      this.pasting = false;
      return;
    }
    if (this.pasting || !this.dialog || !matchesKey(data, Key.enter)) return;
    if (at - this.dialog.opened >= DIALOG_SETTLE_MS) this.dialog.fresh = true;
  }
  open(at = Date.now()) {
    this.dialog = { opened: at, fresh: false };
  }
  close(): boolean {
    const fresh = this.dialog?.fresh === true;
    this.dialog = undefined;
    return fresh;
  }
}

export const exiting = (s: string) =>
  /^(?:(?:退出|关闭)\s*cadence(?:\s*模式)?|exit\s+cadence(?:\s+mode)?)[。.!！]?$/iu.test(
    s.trim(),
  );
const EXIT_ARGS = new Set(["exit", "off", "quit", "退出", "关闭"]);
const result = (text: string) => ({
  content: [{ type: "text" as const, text }],
  details: undefined,
});
/** A refused reply keeps its proven effect: only `none` restores state. */
class CadenceRefusal extends ContractError {
  constructor(
    code: ErrorCode,
    readonly effect: PublicError["effect"],
    readonly detail?: string,
  ) {
    super(code);
    if (detail) this.message = detail;
  }
}
const definite = (error: unknown) =>
  error instanceof CadenceRefusal && error.effect === "none";
/** Codes after which the attachment itself may be dead or superseded. */
const DETACHED = new Set([
  "unavailable",
  "stale",
  "unsupported-context",
  "forbidden",
  "unauthenticated",
]);
const guard = (ctx: ExtensionContext) =>
  ctx.mode === "tui" &&
  ctx.hasUI &&
  ctx.isProjectTrusted() &&
  process.env.CADENCE_SUBAGENT_CHILD !== "1";
const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}\n… (truncated)` : text;
/** One retained step transcript as bounded readable text for the model. */
export function transcriptText(turn: ChatTurn | null): string {
  if (!turn) return "No retained transcript for this step.";
  const lines = [`Transcript (${turn.status})`];
  const history = turn.transcript;
  if (history?.pages && (history.omitted ?? 0) < history.pages)
    lines.push(
      `Archived pages: ${(history.omitted ?? 0) + 1}–${history.pages}. Supply page with transcript: true to read one.`,
    );
  if (history?.omitted)
    lines.push(`Earlier pages 1–${history.omitted} omitted.`);
  if (turn.omitted.other) lines.push("Some activity was clipped or omitted.");
  for (const item of turn.items)
    lines.push(
      item.role === "tool"
        ? `tool ${item.name}${item.error ? " (error)" : ""} ${clip(item.args, 512)}\n→ ${clip(item.text, 4096)}`
        : `${item.role}: ${clip(item.text, 8192)}`,
    );
  if (turn.notice) lines.push(turn.notice);
  return clip(lines.join("\n\n"), 48 * 1024);
}

/** Null only for a persistent session whose file does not exist yet. */
function nativeFileSource(
  file: string | undefined,
  pin = false,
  check?: (fd: number, source: string, size: number) => boolean,
): SessionFileProof | undefined | null {
  if (!file) return undefined;
  try {
    const path = join(realpathSync(dirname(file)), basename(file));
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let held = false;
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (
        stat.isFile() &&
        (!process.getuid || Number(stat.uid) === process.getuid())
      ) {
        const source = sessionFileSource(path, stat);
        const key = source ?? liveFileKey(path, stat);
        if (check && !check(fd, key, Number(stat.size))) return;
        held = !source && pin;
        return {
          key,
          ...(held ? { release: () => closeSync(fd) } : {}),
        };
      }
    } finally {
      if (!held) closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
  }
  return undefined;
}

export function registerCadenceMode(pi: ExtensionAPI): void {
  let state = idle(),
    context: ExtensionContext | undefined,
    generation = 0;
  // A Pi send can contain many model turns. Only a verified user input (either
  // interactive terminal text or Cadence's own /cadence command dispatch) gets
  // a stable sendId, and at most one delivery run may be started per sendId.
  type Send = {
    // Only the current Send's own acknowledged writes advance this revision.
    revision: number;
    designSync?: Promise<boolean>;
    sendId?: string;
    deliveryClaimed?: boolean;
    imageModel?: ImageModelSelector | null;
    matchesImageSend?: () => boolean;
    discussOnly?: boolean;
    delivery:
      | "awaiting-create"
      | "awaiting-append"
      | "bound"
      | "unbound"
      | ((fd: number) => boolean); // Existing file: verify the entry Pi appended.
    investigations: Set<string>;
    stepSnapshots: Map<
      string,
      { totalPages: number; pageHashes: Map<number, string> }
    >;
    confirmed?: DesignDraft;
    matchesSubmission?: () => boolean;
  };
  let send: Send | undefined;
  let guardCalls = new CoordinatorGuard();
  let lastObserved: WorkflowRun | undefined;
  let deliverContinuable = false;
  let syncDeliverSchema: (continuable: boolean) => void = () => {};
  // Bound on session_start, or when Pi first materializes a new session.
  let sessionSource: ReturnType<typeof nativeFileSource>;
  const bindFile = (manager: TrackedManager) => {
    if (!(LIVE_FILE in manager))
      manager[LIVE_FILE] = nativeFileSource(manager.getSessionFile?.(), true);
    sessionSource = manager[LIVE_FILE];
  };
  const releaseFile = (manager: TrackedManager) => {
    manager[LIVE_FILE]?.release?.();
    delete manager[LIVE_FILE];
  };
  let cancelWitness: (() => void) | undefined;
  const onSessionFile = (
    ctx: ExtensionContext,
    check?: (fd: number, size: number) => boolean,
  ) => {
    const file = ctx.sessionManager.getSessionFile?.();
    if (!file) return sessionSource === undefined && !check;
    const expected = sessionSource?.key;
    return (
      !!expected &&
      !!nativeFileSource(
        file,
        false,
        (fd, key, size) => key === expected && (!check || check(fd, size)),
      )
    );
  };
  let startingMessage:
    | Extract<MessageStartEvent["message"], { role: "user" | "custom" }>
    | undefined;
  pi.on("message_end", (event, ctx) => {
    const origin = send;
    if (
      event.message.role !== "user" &&
      event.message.role !== "assistant" &&
      event.message.role !== "custom"
    )
      return;
    const message =
      event.message.role === "assistant"
        ? "assistant"
        : (startingMessage ?? event.message);
    startingMessage = undefined;
    if (
      event.message.role === "custom" &&
      origin?.delivery !== "awaiting-append"
    )
      return;
    const manager: TrackedManager = ctx.sessionManager;
    if (sessionSource !== null) {
      if (origin?.delivery === "awaiting-append") {
        origin.delivery = "unbound";
        onSessionFile(ctx, (_fd, size) => {
          origin.delivery = writtenMessage(manager, message, size);
          return true;
        });
      }
      return;
    }
    cancelWitness?.();
    const eligible = origin?.delivery === "awaiting-create";
    if (origin) origin.delivery = "unbound";
    cancelWitness = witnessFirstAppend(manager, message, (proof) => {
      sessionSource = manager[LIVE_FILE] = proof;
      if (eligible) origin.delivery = "bound";
    });
  });
  const beginSend = (ctx: ExtensionContext): Send => ({
    revision: ownerRevision,
    delivery:
      sessionSource === null &&
      nativeFileSource(ctx.sessionManager.getSessionFile()) === null
        ? "awaiting-create"
        : !onSessionFile(ctx)
          ? "unbound"
          : sessionSource
            ? "awaiting-append"
            : "bound",
    investigations: new Set(),
    stepSnapshots: new Map(),
  });
  const boundSend = (ctx: ExtensionContext) => {
    const origin = send;
    if (!origin) return;
    const delivery = origin.delivery;
    const verify =
      typeof delivery === "function"
        ? (fd: number) => {
            origin.delivery = delivery(fd) ? "bound" : "unbound";
            return origin.delivery === "bound";
          }
        : undefined;
    if (!onSessionFile(ctx, verify) || origin.delivery !== "bound") return;
    if (origin.matchesSubmission) {
      if (!origin.matchesSubmission()) origin.confirmed = undefined;
      delete origin.matchesSubmission;
    }
    return origin;
  };
  // Pi's sendUserMessage fires `input` with source === "extension" and no caller ID.
  // Carry a one-shot dispatch token across Pi's awaits for /cadence <goal> and
  // /cadence design so Cadence's own command dispatches stay distinguishable
  // from foreign extensions.
  type DispatchToken = {
    sendId: string;
    text: string;
    design?: DesignDraft;
    used?: boolean;
  };
  const cadenceDispatch = new AsyncLocalStorage<DispatchToken>();
  type PendingUserInput = {
    sendId: string;
    submit?: () => Promise<boolean>;
    text: string;
    design?: DesignDraft;
    discussOnly?: boolean;
    dispatch?: DispatchToken;
  };
  type QueuedEntry =
    | ({ authorized: true; behavior: "steer" | "followUp" } & PendingUserInput)
    | { authorized: false; behavior: "steer" | "followUp"; text: string };
  let pendingInput: PendingUserInput | undefined;
  let queuedSteers: QueuedEntry[] = [];
  let queuedFollowUps: QueuedEntry[] = [];
  // null marks an unmatched prompt: it cannot borrow a queued Send's text.
  let activePrompt: PendingUserInput | null | undefined;
  const clearQueues = () => {
    queuedSteers = [];
    queuedFollowUps = [];
  };
  const forgetSend = () => {
    cancelWitness?.();
    cancelWitness = undefined;
    send = undefined;
    startingMessage = undefined;
    pendingInput = undefined;
    clearQueues();
    activePrompt = undefined;
  };
  type Mutation = { generation: number; assertCurrent(): void };
  let mutation: Mutation | undefined;
  const changing = async <T>(
    ctx: ExtensionContext,
    body: (claim: Mutation) => Promise<T>,
    bindSend = false,
  ) => {
    active(ctx);
    const origin = send;
    if (mutation?.generation === generation)
      throw new Error(
        "A Cadence request is already in progress. Use cadence_status; no additional work was sent.",
      );
    const claim: Mutation = {
      generation,
      assertCurrent() {
        if (
          claim.generation !== generation ||
          mutation !== claim ||
          (bindSend && send !== origin)
        )
          throw new ContractError("stale");
        active(ctx);
      },
    };
    mutation = claim;
    try {
      if (bindSend && origin?.designSync) {
        if (!(await origin.designSync)) throw new ContractError("stale");
        claim.assertCurrent();
      }
      return await body(claim);
    } finally {
      if (mutation === claim) mutation = undefined;
    }
  };
  const changingSend = <T>(
    ctx: ExtensionContext,
    body: (claim: Mutation) => Promise<T>,
  ) => changing(ctx, body, true);
  let allowStart = false,
    reattach = false;
  let ownerRevision = 0,
    ownerControlSupported = false,
    announcedSettledRun: string | undefined;
  let pendingDismissDiscuss: { id: string; revision: number } | undefined;
  // A cold /cadence may defer its single enable until the first owner tool.
  // Reconnection alone never authorizes enabling a newer, disabled record.
  let entryRevision: number | undefined;
  const acknowledgeWrite = (expected: number, revision: number) => {
    if (send?.revision === expected) send.revision = revision;
    ownerRevision = revision;
  };
  let attaching: Promise<void> | undefined,
    selecting: Promise<void> | undefined;
  let unsubscribe: (() => void) | undefined,
    poll: ReturnType<typeof setInterval> | undefined;
  let watchRevision = 0,
    warnedPreferences = false;
  /** Tools to restore while this session shows only Cadence + readonly tools. */
  let applied: string[] | undefined;
  /** Readonly Pi tools enabled alongside Cadence tools in this session. */
  let activeReadonly: string[] = [];
  /** A run whose unknown outcome the user explicitly observed. */
  let acknowledgedUnknown: string | undefined;
  /** Workflow results that finished while Pi was busy, appended once idle. */
  let pending: { generation: number; content: string }[] = [];
  const dialogGuard = new DialogGuard(),
    connection = new NativeConnection();
  const client = () => {
    if (!connection.client) throw new ContractError("unavailable");
    return connection.client;
  };
  const value = <T>(reply: Reply<T>): T => {
    if (reply.kind === "ok") return reply.value;
    if (DETACHED.has(reply.error.code)) reattach = true;
    throw new CadenceRefusal(
      reply.error.code,
      reply.error.effect,
      reply.error.detail,
    );
  };
  const persist = () => pi.appendEntry(CADENCE_MODE_ENTRY, { ...state });
  /** Mode is engaged only in the trusted interactive terminal it belongs to;
   * elsewhere (print/RPC/untrusted) a saved mode is inert, never a lock. */
  const engaged = (ctx: ExtensionContext) =>
    state.enabled && guard(ctx) && ctx.cwd === state.cwd;
  const status = (text = "ready") =>
    context?.ui.setStatus(
      "cadence",
      !state.enabled
        ? undefined
        : context && engaged(context)
          ? `Cadence • ${text}`
          : "Cadence • inactive here",
    );
  const readonlyTools = (
    ctx: ExtensionContext,
    previous: readonly string[],
  ): string[] => {
    const available =
      typeof pi.getAllTools === "function"
        ? new Set(pi.getAllTools().map((tool) => tool.name))
        : null;
    const fallback = () =>
      previous.filter(
        (name) =>
          (READONLY_TOOLS as readonly string[]).includes(name) &&
          (!available || available.has(name)),
      );
    let selected: string[] | undefined;
    try {
      const manager = SettingsManager.create(ctx.cwd, agentDir(), {
        projectTrusted: ctx.isProjectTrusted(),
      });
      if (manager.drainErrors().length) return fallback();
      selected = manager.getDefaultTools();
    } catch {
      return fallback();
    }
    const desired =
      selected === undefined
        ? [...READONLY_TOOLS]
        : selected.filter((name) =>
            (READONLY_TOOLS as readonly string[]).includes(name),
          );
    return available ? desired.filter((name) => available.has(name)) : desired;
  };
  const hide = () => {
    const current = pi.getActiveTools();
    if (current.some((n) => ALL_CADENCE_TOOLS.includes(n)))
      pi.setActiveTools(current.filter((n) => !ALL_CADENCE_TOOLS.includes(n)));
  };
  const release = () => {
    activeReadonly = [];
    if (!applied) return;
    const previous = applied;
    applied = undefined;
    pi.setActiveTools(previous);
  };
  const engage = (ctx?: ExtensionContext) => {
    if (!applied) {
      const current = pi
        .getActiveTools()
        .filter((n) => !ALL_CADENCE_TOOLS.includes(n));
      applied = state.previousTools.length ? state.previousTools : current;
    }
    activeReadonly = ctx
      ? readonlyTools(ctx, applied)
      : applied.filter((name) =>
          (READONLY_TOOLS as readonly string[]).includes(name),
        );
    pi.setActiveTools([...activeReadonly, ...TOOLS]);
  };
  const stopPolling = () => {
    ++watchRevision;
    clearInterval(poll);
    poll = undefined;
  };
  const active = (ctx: ExtensionContext) => {
    if (!state.enabled)
      throw new Error(
        "Cadence mode is off in this conversation. Accepted work, if any, continues in the project owner.",
      );
    if (!engaged(ctx)) throw new ContractError("forbidden");
    context = ctx;
  };
  const summarize = (run: WorkflowRun) => {
    const epicSummary = formatEpicCliSummary(run);
    const waveLines = formatWaveDagLines(run);
    const breakerPrompt = formatBreakerCliPrompt(run);
    const continuation = inlineContinuation(run);
    const epicBlock = [
      epicSummary,
      ...waveLines,
      ...(breakerPrompt ? [breakerPrompt] : []),
    ]
      .filter(Boolean)
      .join("\n");
    const continuationLine = continuation
      ? `\nContinuation: ${JSON.stringify(continuation)} (pass continueFrom: ${JSON.stringify(run.id)} to cadence_deliver)`
      : "";
    return `Cadence ${run.status} • ${run.goal}\nRun: ${run.id} · route revision ${run.revision ?? 0} · stepsBefore ${run.stepsBefore ?? 0}${epicBlock ? `\n${epicBlock}` : ""}\n${workflowDiagnostics(run)}\n${readableDeliveryRun(run)}\n${run.steps.map((s) => `${s.kind} ${s.id}${s.investigation ? ` · investigation ${s.investigation}` : ""}: ${stepDisplayState(s)}${s.exitCode === null ? "" : ` (exit ${s.exitCode})`}\n${s.text}${s.truncated ? "\n[Preview truncated; full result retained by owner.]" : ""}`).join("\n")}\n${run.notice}${run.mergedCommit ? `\nLocal merge: ${run.mergedCommit}` : ""}${continuationLine}${run.status === "unknown" ? "\nOutcome unknown: neither completed nor failed. Its actual effects are not inferred, and the owner keeps any fences." : ""}\n${!hasReviewHistory(run) ? "" : "Automatic review is not human review. "}Cadence mode remains enabled.`;
  };
  const agentDir = () => getAgentDir();
  const routeTable = (ctx: ExtensionContext) => {
    try {
      return routeTableBrief(resolveWorkspace(ctx.cwd).root, []);
    } catch {
      return "";
    }
  };
  const conversation = (ctx: ExtensionContext) => {
    const cwd = resolveWorkspace(ctx.cwd).cwd;
    return {
      id: decodeSessionId(ctx.sessionManager.getSessionId()),
      cwd,
    };
  };
  const launchOwner = async (ctx: ExtensionContext) => {
    if (process.env.CADENCE_AUTOSTART === "0")
      throw new Error(
        "On-demand owner startup is disabled by CADENCE_AUTOSTART=0. Start the project explicitly or change that preference.",
      );
    const bun = !!process.versions.bun;
    const cli = fileURLToPath(new URL("./service-cli.mjs", import.meta.url));
    if (!existsSync(cli))
      throw new Error(
        `Cadence build output is missing (${cli}). If running from a local checkout, build it first with: bun run build`,
      );
    // The child has no interactive terminal. Resolve a blocked holder here,
    // before the one launch, while this conversation still owns the intent.
    const expected = generation;
    const check = () => {
      active(ctx);
      if (generation !== expected || !allowStart)
        throw new ContractError("stale");
    };
    const { describeDiagnosis, prepareOwner } = await import(
      "./service/owner-recovery.ts"
    );
    check();
    const target = new ServiceCoordination(
      effectiveWorkspace(ctx.cwd).workspace,
    );
    const blocked = await prepareOwner(
      target,
      async (question) => {
        check();
        const consent = await confirm(
          ctx,
          "Cadence project startup",
          question,
          "Cancel",
          "Confirm and continue",
        );
        check();
        return consent;
      },
      "native",
    );
    check();
    if (blocked)
      throw new Error(describeDiagnosis(blocked, target.store.root).trim());
    // Pi's default agentDir initializes a new project only; an existing project
    // keeps its persisted host-config selection without triggering a conflict.
    const openArgs = target.hasSavedSelection()
      ? [cli, "project", "open", ctx.cwd]
      : [cli, "project", "open", ctx.cwd, "--agent-dir", agentDir()];
    const launched = await pi.exec(bun ? "node" : process.execPath, openArgs, {
      timeout: 20000,
    });
    if (launched.killed || launched.code !== 0)
      throw new Error(
        `Cadence project owner could not start${launched.killed ? " before its startup deadline" : ""}.${bun ? " Pi runs on Bun here; on-demand startup needs Node.js 22.19+ on PATH." : ""}${launched.stderr.trim() ? `\n${launched.stderr.trim().split("\n").slice(-3).join("\n")}` : ""}`,
      );
    let workspace = effectiveWorkspace(ctx.cwd).workspace;
    try {
      const report = JSON.parse(
        launched.stdout.trim().split("\n").at(-1) ?? "",
      );
      if (typeof report?.workspace === "string") workspace = report.workspace;
    } catch {
      // Optional path detail only.
    }
    if (!announcedOwners.has(workspace)) {
      announcedOwners.add(workspace);
      ctx.ui.notify(
        `Cadence started a background project owner for ${workspace}. It keeps running after Pi exits so accepted work can finish; it is not a boot service. Stop it explicitly with: ${projectStopCommand(workspace)}`,
        "info",
      );
    }
  };
  /** Pure-readonly check of Owner-persisted conversation control state when the
   * Owner is offline. Never starts the Owner or writes to disk; corrupt records
   * fail closed so Cadence never silently downgrades to ordinary editing tools. */
  const readLocalOwnerControl = (
    ctx: ExtensionContext,
  ): { state: CadenceConversation } | { problem: true } | undefined => {
    let sessionId: string;
    try {
      sessionId = decodeSessionId(ctx.sessionManager.getSessionId());
    } catch {
      return undefined;
    }
    let coord: ServiceCoordination;
    try {
      coord = new ServiceCoordination(effectiveWorkspace(ctx.cwd).workspace);
    } catch {
      return undefined;
    }
    if (!coord.files.directory(coord.directory)) return undefined;
    const controlPath = join(
      coord.directory,
      "conversation-workflows-v1",
      sessionId,
      "state.json",
    );
    const linkPath = join(
      coord.directory,
      "conversations-v1",
      "control-links",
      `${sessionId}.json`,
    );
    try {
      const linkSnap = coord.files.read(linkPath, 64 * 1024);
      const stateSnap = coord.files.read(controlPath, 384 * 1024);
      if (
        !linkSnap &&
        !stateSnap &&
        !coord.files.directory(dirname(controlPath))
      )
        return undefined;
      if (!linkSnap || !stateSnap) return { problem: true };
      const link = closed(
        parseWireJson(linkSnap.bytes.toString("utf8"), 64 * 1024),
        ["schema", "conversationId"],
      );
      if (
        link.schema !== "cadence-conversation-control/1" ||
        link.conversationId !== sessionId
      )
        return { problem: true };
      const record = closed(
        parseWireJson(stateSnap.bytes.toString("utf8"), 384 * 1024),
        ["schema", "state"],
      );
      const decoded = decodeCadenceConversation(record.state);
      if (
        record.schema !== "cadence-conversation-workflow/1" ||
        decoded.id !== sessionId ||
        decoded.notice !== undefined
      )
        return { problem: true };
      return { state: decoded };
    } catch {
      return { problem: true };
    }
  };
  const branchDesign = (ctx: ExtensionContext, draft?: DesignDraft) => {
    const anchor = draft?.anchor;
    if (!anchor) return draft;
    try {
      if (
        anchor.session === ctx.sessionManager.getSessionId() &&
        ctx.sessionManager
          .getBranch()
          .some((entry) => entry.id === anchor.entry)
      )
        return draft;
    } catch {
      /* An unreadable branch cannot supply choices. */
    }
    return undefined;
  };
  const applyOwnerState = (
    ctx: ExtensionContext,
    remote: CadenceConversation,
  ) => {
    ownerRevision = remote.revision;
    if (remote.notice) {
      if (!state.enabled) {
        state = {
          ...state,
          enabled: true,
          cwd: ctx.cwd,
          previousTools: state.previousTools.length
            ? state.previousTools
            : pi.getActiveTools().filter((n) => !ALL_CADENCE_TOOLS.includes(n)),
        };
      }
      if (engaged(ctx)) engage(ctx);
      if (ctx.hasUI)
        ctx.ui.notify(
          "Cadence control state for this conversation is unreadable; keeping Cadence readonly mode active.",
          "warning",
        );
      return;
    }
    if (remote.revision === 0) return;
    const latestRun = remote.runs.at(-1) ?? state.runId;
    if (poll && (!remote.enabled || latestRun !== state.runId)) stopPolling();
    const wasEnabled = state.enabled;
    const dismissed =
      pendingDismissDiscuss !== undefined &&
      remote.design?.submitted === true &&
      remote.design.next === "discuss" &&
      remote.design.id === pendingDismissDiscuss.id &&
      remote.design.revision === pendingDismissDiscuss.revision;
    if (!dismissed) pendingDismissDiscuss = undefined;
    state = {
      ...state,
      enabled: remote.enabled,
      cwd: remote.enabled ? ctx.cwd : state.cwd,
      design: dismissed ? undefined : branchDesign(ctx, remote.design),
      runId: latestRun,
      previousTools:
        remote.enabled && !state.previousTools.length
          ? pi.getActiveTools().filter((n) => !ALL_CADENCE_TOOLS.includes(n))
          : state.previousTools,
    };
    if (engaged(ctx)) engage(ctx);
    else if (wasEnabled) {
      release();
      hide();
    }
    status();
  };
  const readOwnerConversation = async (
    ctx: ExtensionContext,
  ): Promise<CadenceConversation | undefined> => {
    if (!connection.client) return undefined;
    let sessionId: string;
    try {
      sessionId = decodeSessionId(ctx.sessionManager.getSessionId());
    } catch {
      return undefined;
    }
    const expected = generation;
    const reply = await connection.client.workbenchRead({
      kind: "cadence-conversation",
      id: sessionId,
    });
    if (
      generation !== expected ||
      reply.kind !== "ok" ||
      reply.value.kind !== "cadence-conversation"
    )
      return undefined;
    ownerControlSupported = true;
    return reply.value.state;
  };
  const syncFromOwner = async (
    ctx: ExtensionContext,
    enableAt?: number,
  ): Promise<CadenceConversation | undefined> => {
    const expected = generation;
    const remote = await readOwnerConversation(ctx);
    if (generation !== expected) throw new ContractError("stale");
    if (!remote) return undefined;
    if (
      enableAt === remote.revision &&
      state.enabled &&
      !remote.enabled &&
      !remote.notice &&
      connection.client
    ) {
      const pushed = await connection.client.workbenchCommand({
        kind: "cadence-mode",
        commandId: randomUUID(),
        conversationId: remote.id,
        enabled: true,
        expectedRevision: remote.revision,
      });
      if (generation !== expected) throw new ContractError("stale");
      if (
        pushed.kind === "ok" &&
        (pushed.value.kind === "cadence-mode" ||
          pushed.value.kind === "cadence-conversation")
      ) {
        acknowledgeWrite(remote.revision, pushed.value.state.revision);
        applyOwnerState(ctx, pushed.value.state);
        return pushed.value.state;
      }
      if (pushed.kind === "error" && pushed.error.code === "stale") {
        const latest = await readOwnerConversation(ctx);
        if (latest && generation === expected) {
          applyOwnerState(ctx, latest);
          return latest;
        }
      }
      throw new ContractError(
        pushed.kind === "error" ? pushed.error.code : "invalid",
      );
    }
    applyOwnerState(ctx, remote);
    return remote;
  };
  const ownerRunning = (ctx: ExtensionContext): boolean => {
    try {
      const observed = new ServiceCoordination(
        effectiveWorkspace(ctx.cwd).workspace,
      ).inspect();
      return (
        observed.status !== "absent" &&
        observed.status !== "stopped" &&
        "epoch" in observed &&
        !!observed.epoch
      );
    } catch {
      return false;
    }
  };
  const disableOwnerMode = async (ctx: ExtensionContext, expected: number) => {
    if (!connection.client || !ownerControlSupported || generation !== expected)
      return;
    let sessionId: string;
    try {
      sessionId = decodeSessionId(ctx.sessionManager.getSessionId());
    } catch {
      return;
    }
    const reply = await connection.client.workbenchCommand({
      kind: "cadence-mode",
      commandId: randomUUID(),
      conversationId: sessionId,
      enabled: false,
      expectedRevision: ownerRevision,
    });
    if (generation !== expected) return;
    if (reply.kind === "ok" && reply.value.kind === "cadence-mode") {
      ownerRevision = reply.value.state.revision;
      return;
    }
    if (reply.kind === "error" && reply.error.code === "stale") {
      const remote = await readOwnerConversation(ctx);
      if (generation !== expected || !remote || !connection.client) return;
      ownerRevision = remote.revision;
      if (remote.enabled && !remote.notice) {
        const retried = await connection.client.workbenchCommand({
          kind: "cadence-mode",
          commandId: randomUUID(),
          conversationId: sessionId,
          enabled: false,
          expectedRevision: ownerRevision,
        });
        if (
          generation === expected &&
          retried.kind === "ok" &&
          retried.value.kind === "cadence-mode"
        )
          ownerRevision = retried.value.state.revision;
      }
    }
  };
  /** Publish or revise one batch. Do not use a newer receipt for older choices. */
  const syncDesign = async (
    ctx: ExtensionContext,
    draft: DesignDraft,
    publish = false,
    options?: { revokeImageGrant?: boolean },
  ) => {
    const expected = generation,
      revision = ownerRevision;
    const identity = {
      commandId: randomUUID(),
      conversationId: decodeSessionId(ctx.sessionManager.getSessionId()),
    };
    const reply = await client().workbenchCommand(
      publish
        ? {
            kind: "cadence-design-publish",
            ...identity,
            expectedRevision: revision,
            design: draft,
          }
        : {
            kind: "cadence-design-edit",
            ...identity,
            revision,
            designId: draft.id,
            answers: draft.answers,
            head: ctx.sessionManager.getLeafId?.() ?? null,
            ...(draft.submitted && !options?.revokeImageGrant
              ? { submit: true }
              : {}),
            ...(options?.revokeImageGrant ? { revokeImageGrant: true } : {}),
          },
    );
    if (expected !== generation) throw new ContractError("stale");
    if (
      reply.kind === "ok" &&
      (reply.value.kind ===
        (publish ? "cadence-design-published" : "cadence-design-edited") ||
        reply.value.kind === "cadence-conversation")
    ) {
      const next = reply.value.state;
      if (
        next.id !== identity.conversationId ||
        !next.enabled ||
        next.revision !== revision + 1 ||
        (!publish &&
          (!next.design || canonicalJson(next.design) !== canonicalJson(draft)))
      )
        throw new ContractError("stale");
      acknowledgeWrite(revision, next.revision);
      return;
    }
    if (reply.kind === "error" && reply.error.code === "stale") {
      await syncFromOwner(ctx);
      if (ctx.hasUI)
        ctx.ui.notify(
          "Design choices were updated from another client; refreshed latest state.",
          "info",
        );
    }
    throw new ContractError(
      reply.kind === "error" ? reply.error.code : "invalid",
    );
  };
  /** Clear a finished discuss-only batch on an already-connected Owner by exact
   * identity and revision. Never starts a stopped Owner. */
  const clearDiscussDesign = async (
    ctx: ExtensionContext,
    design: DesignDraft,
    revision: number,
    expected: number,
  ): Promise<boolean> => {
    if (!connection.client || !ownerControlSupported || generation !== expected)
      return true;
    let sessionId: string;
    try {
      sessionId = decodeSessionId(ctx.sessionManager.getSessionId());
    } catch {
      return true;
    }
    const reply = await connection.client.workbenchCommand({
      kind: "cadence-design-clear",
      commandId: randomUUID(),
      conversationId: sessionId,
      expectedRevision: revision,
      designId: design.id,
      designRevision: design.revision,
    });
    if (generation !== expected) return false;
    if (
      reply.kind === "ok" &&
      (reply.value.kind === "cadence-design-cleared" ||
        reply.value.kind === "cadence-conversation")
    ) {
      acknowledgeWrite(revision, reply.value.state.revision);
      if (
        pendingDismissDiscuss?.id === design.id &&
        pendingDismissDiscuss.revision === design.revision
      )
        pendingDismissDiscuss = undefined;
      return true;
    }
    if (reply.kind === "error" && reply.error.code === "stale") {
      await syncFromOwner(ctx);
      return false;
    }
    return true;
  };
  const ensureAttached = (ctx: ExtensionContext, passive = false) => {
    if (attaching) return attaching;
    const expected = generation;
    const check = () => {
      if (generation !== expected) throw new ContractError("stale");
      active(ctx);
    };
    const operation = (async () => {
      const broken = !!connection.client && (reattach || !connection.session);
      if (connection.client && !broken) return;
      reattach = false;
      if (broken) connection.forgetSuperseded();
      const observed = new ServiceCoordination(
        effectiveWorkspace(ctx.cwd).workspace,
      ).inspect();
      const notRunning =
        observed.status === "absent" || observed.status === "stopped";
      if (notRunning && allowStart && !passive) {
        await launchOwner(ctx);
        check();
      }
      try {
        await connection.attach(ctx.cwd);
      } catch (error) {
        check();
        if (notRunning || !allowStart || passive) {
          reattach = true;
          throw error;
        }
        await launchOwner(ctx);
        check();
        connection.forgetSuperseded();
        try {
          await connection.attach(ctx.cwd);
        } catch (again) {
          check();
          reattach = true;
          throw again;
        }
      }
      check();
      const enableAt = entryRevision;
      entryRevision = undefined;
      if (!(await syncFromOwner(ctx, enableAt))) {
        reattach = true;
        throw new ContractError("unavailable");
      }
      check();
    })();
    attaching = operation;
    return operation.finally(() => {
      if (attaching === operation) attaching = undefined;
    });
  };
  const ensureModel = (ctx: ExtensionContext) => {
    if (selecting) return selecting;
    const expected = generation;
    const operation = (async () => {
      const location = conversation(ctx);
      const catalog = value(await client().models(undefined, location));
      if (generation !== expected) throw new ContractError("stale");
      if (catalog.selected) return;
      const observed = value(
        await client().workbenchRead({
          kind: "conversation-context",
          location,
        }),
      );
      if (generation !== expected || observed.kind !== "conversation-context")
        throw new ContractError("stale");
      let saved: ModelSelector | null = observed.context.model,
        unreadable = false;
      if (!saved) {
        const prefReply = await client().workbenchRead({
          kind: "workflow-role-settings",
        });
        if (generation !== expected) throw new ContractError("stale");
        if (
          prefReply.kind === "ok" &&
          prefReply.value.kind === "workflow-role-settings"
        ) {
          saved = prefReply.value.defaultModel ?? null;
        } else if (
          prefReply.kind === "error" &&
          ["corrupt-selected", "invalid"].includes(prefReply.error.code)
        ) {
          unreadable = true;
          if (!warnedPreferences) {
            warnedPreferences = true;
            ctx.ui.notify(
              "Cadence model preference file is unreadable; using the current Pi model. Ask Cadence to change its model to rewrite that file.",
              "warning",
            );
          }
        }
      }
      let selected: ModelSelector | null = null;
      if (saved) {
        if (catalogOffers(catalog.entries, saved)) {
          selected = saved;
        } else {
          const entry = catalog.entries.find(
            (e) =>
              e.provider === saved.provider &&
              e.model === saved.model &&
              e.api === saved.api,
          );
          const aligned = entry
            ? nearestSelectableThinkingLevel(entry.thinking, saved.thinking)
            : null;
          if (entry && aligned) {
            selected = {
              ...saved,
              thinking: aligned as ModelSelector["thinking"],
            };
            ctx.ui.notify(
              `The saved thinking level "${saved.thinking}" is no longer available for ${saved.provider}/${saved.model}; using "${aligned}" instead.`,
              "warning",
            );
          }
        }
      }
      selected ??= ctx.model
        ? decodeModelSelector({
            provider: ctx.model.provider,
            model: ctx.model.id,
            api: ctx.model.api,
            thinking: ctx.thinkingLevel,
          })
        : null;
      if (!selected)
        throw new Error("Choose a Pi model before entering Cadence.");
      value(
        await client().workbenchCommand({
          kind: "restore-model",
          commandId: randomUUID(),
          epoch: catalog.version.epoch,
          location,
          expected: catalog.version,
          choice: selected,
        }),
      );
      if (generation !== expected) throw new ContractError("stale");
      if (!saved && !unreadable) {
        await client()
          .workbenchCommand({
            kind: "cadence-preferences-save",
            commandId: randomUUID(),
            epoch: catalog.version.epoch,
            defaultModel: selected,
          })
          .catch(() => {
            // Remembering is optional; the owner already uses this model.
          });
      }
    })();
    selecting = operation;
    return operation.finally(() => {
      if (selecting === operation) selecting = undefined;
    });
  };
  const connect = async (
    ctx: ExtensionContext,
    selectModel = true,
    passive = false,
  ) => {
    const expected = generation;
    active(ctx);
    await ensureAttached(ctx, passive);
    if (generation !== expected) throw new ContractError("stale");
    if (!connection.client) throw new ContractError("unavailable");
    if (selectModel) await ensureModel(ctx);
    if (generation !== expected) throw new ContractError("stale");
  };
  const request = async (
    ctx: ExtensionContext,
    input: WorkflowRequest,
    commandId: string = randomUUID(),
    sending?: () => void,
    claim?: Mutation,
    control?: {
      consumedDesign?: { id: string; revision: number };
      dismissedDesign?: { id: string; revision: number };
    },
  ): Promise<WorkflowResponse> => {
    claim?.assertCurrent();
    const expected = generation;
    await connect(
      ctx,
      input.action === "research" || input.action === "deliver",
    );
    if (!connection.client || !connection.session)
      throw new ContractError("unavailable");
    const revision = ownerRevision;
    if (input.action === "deliver" && send?.revision !== revision)
      throw new ContractError("stale");
    const command = {
      kind: "workflow" as const,
      commandId,
      epoch: connection.session.epoch,
      request: input,
      ...(input.action === "deliver"
        ? {
            expectedRevision: revision,
            ...(control?.consumedDesign
              ? { consumedDesign: control.consumedDesign }
              : {}),
            ...(control?.dismissedDesign
              ? { dismissedDesign: control.dismissedDesign }
              : {}),
          }
        : {}),
    };
    if (expected !== generation) throw new ContractError("stale");
    claim?.assertCurrent();
    active(ctx);
    // Everything before this point had no owner effect.
    sending?.();
    const reply = await connection.client.workbenchCommand(command);
    const r = value(reply);
    if (generation !== expected) throw new ContractError("stale");
    claim?.assertCurrent();
    if (r.kind !== "workflow") throw new ContractError("invalid");
    const response = r.response;
    if (
      ((input.action === "deliver" || input.action === "research") &&
        (response.type !== "run" || response.run.id !== commandId)) ||
      (input.action === "cancel" &&
        (response.type !== "run" || response.run.id !== input.runId))
    )
      throw new ContractError("unavailable");
    if (
      (input.action === "deliver" || input.action === "research") &&
      ownerControlSupported
    ) {
      const remote = await readOwnerConversation(ctx).catch(() => undefined);
      if (
        generation === expected &&
        remote &&
        remote.revision > ownerRevision
      ) {
        // linkAdmittedRun writes exactly once. A larger jump also includes
        // another client's control change, not a revision this Send can use.
        if (
          remote.revision === revision + 1 &&
          remote.runs.at(-1) === commandId
        )
          acknowledgeWrite(revision, remote.revision);
        else applyOwnerState(ctx, remote);
      }
    }
    return response;
  };
  const observe = async (
    ctx: ExtensionContext,
    id: string,
    passive = true,
    current?: () => boolean,
  ): Promise<{ run: WorkflowRun } | { absent: true }> => {
    const expected = generation;
    const check = () => {
      if (generation !== expected || (current && !current()))
        throw new ContractError("stale");
    };
    await connect(ctx, false, passive);
    check();
    const reader = client();
    const reply = await reader.workbenchRead({ kind: "workflow", id });
    // Stale replies must not trigger a roster read, flag the current attachment
    // for reconnect, or replace the run used for the next Send's tool schema.
    check();
    if (reply.kind === "error" && reply.error.code === "unavailable") {
      const roster = await reader.workbenchRead({ kind: "workflow-active" });
      check();
      if (
        roster.kind === "ok" &&
        roster.value.kind === "workflow-active" &&
        !roster.value.runs.some((run) => run.id === id)
      )
        return { absent: true };
    }
    const r = value(reply);
    if (
      r.kind !== "workflow" ||
      r.response.type !== "run" ||
      r.response.run.id !== id
    )
      throw new ContractError("invalid");
    if (id === state.runId && engaged(ctx)) {
      lastObserved = r.response.run;
      syncDeliverSchema(continuationCandidate(r.response.run));
    }
    return { run: r.response.run };
  };
  const forget = (id: string) => {
    if (state.runId !== id) return "";
    stopPolling();
    state.runId = null;
    persist();
    return `Attempted run ${id} is not known to the owner and is not active, so it was never accepted. Cadence forgot it; nothing was replayed.\n`;
  };
  const requireSettledRun = async (ctx: ExtensionContext, claim: Mutation) => {
    claim.assertCurrent();
    const id = state.runId;
    if (!id) return "";
    const seen = await observe(ctx, id, false);
    claim.assertCurrent();
    if ("absent" in seen) return forget(id);
    const previous = seen.run;
    if (["running", "queued"].includes(previous.status))
      throw new Error(
        "The current workflow is still active. Keep discussing or use cadence_status/cadence_cancel; do not replace its identity with another goal.",
      );
    if (previous.status === "unknown" && acknowledgedUnknown !== previous.id)
      throw new Error(
        `Workflow ${previous.id} has an unknown outcome (for example, its owner stopped while it ran); it is neither completed nor failed. Call cadence_status to observe it explicitly; after that research or a new delivery may continue.`,
      );
    return "";
  };
  const deliverNotice = (
    ctx: ExtensionContext,
    run: WorkflowRun,
    append: boolean,
  ) => {
    // A resumed Epic can pause again or complete under the same run ID.
    const pause = run.epic?.activePause ?? run.epic?.activeBreaker;
    const settlement = `${run.id}:${run.status}:${pause?.id ?? ""}`;
    if (announcedSettledRun === settlement) return;
    announcedSettledRun = settlement;
    ctx.ui.notify(
      `Cadence workflow ${run.status}: ${run.goal.slice(0, 160)}`,
      run.status === "completed" ? "info" : "warning",
    );
    if (!append) return;
    if (ctx.isIdle())
      pi.sendMessage(
        {
          customType: "cadence-workflow-result",
          content: summarize(run),
          display: true,
        },
        { triggerTurn: false },
      );
    else pending.push({ generation, content: summarize(run) });
  };
  const flush = (ctx: ExtensionContext) => {
    if (!pending.length || !ctx.isIdle()) return;
    const ready = pending.filter((p) => p.generation === generation);
    pending = [];
    for (const p of ready)
      pi.sendMessage(
        {
          customType: "cadence-workflow-result",
          content: p.content,
          display: true,
        },
        { triggerTurn: false },
      );
  };
  const watch = (ctx: ExtensionContext, id: string) => {
    stopPolling();
    const expected = generation,
      revision = watchRevision;
    const current = () =>
      revision === watchRevision &&
      generation === expected &&
      state.runId === id &&
      engaged(ctx);
    // Rewatching the same run does not inherit an older read's busy flag.
    let busy = false;
    poll = setInterval(() => {
      if (!current()) {
        if (revision === watchRevision) stopPolling();
        return;
      }
      if (busy) return;
      busy = true;
      void observe(ctx, id, true, current)
        .then((seen) => {
          if (!current()) return;
          if ("absent" in seen) {
            stopPolling();
            status("ready");
            return;
          }
          const run = seen.run;
          status(
            run.status === "running" || run.status === "queued"
              ? run.stage
                ? `${run.stage} · ${run.phase}`
                : run.phase
              : "ready",
          );
          if (!["running", "queued"].includes(run.status)) {
            stopPolling();
            deliverNotice(ctx, run, true);
          }
        })
        .catch(() => {
          if (!current()) return;
          stopPolling();
          status("observation unavailable; work may continue");
        })
        .finally(() => {
          busy = false;
        });
    }, 2000);
    poll.unref?.();
  };
  let consentEpoch = 0;
  /** High-impact confirmation dialogs (Cancel, Model switch) require a typed,
   * non-paste Enter after the dialog settled. */
  const pick = async (
    ctx: ExtensionContext,
    title: string,
    options: string[],
  ) => {
    const expected = consentEpoch;
    dialogGuard.open();
    let choice: string | undefined;
    try {
      choice = await ctx.ui.select(title, options);
    } finally {
      if (expected === consentEpoch && !dialogGuard.close()) choice = undefined;
    }
    if (expected !== consentEpoch) throw new ContractError("stale");
    return choice;
  };
  const confirm = async (
    ctx: ExtensionContext,
    title: string,
    message: string,
    safe: string,
    act: string,
  ) => (await pick(ctx, `${title}\n${message}`, [safe, act])) === act;
  const revokeConsent = () => {
    ++consentEpoch;
    dialogGuard.close();
    allowStart = false;
    entryRevision = undefined;
  };
  const retireGeneration = () => {
    ++generation;
    attaching = selecting = undefined;
    pendingDismissDiscuss = undefined;
    lastObserved = undefined;
    syncDeliverSchema(false);
    forgetSend();
    revokeConsent();
    pending = [];
    stopPolling();
  };
  const leave = async () => {
    retireGeneration();
    ownerControlSupported = false;
    reattach = false;
    return connection.detach();
  };
  const exit = (ctx: ExtensionContext) => {
    context = ctx;
    if (!state.enabled) {
      ctx.ui.notify(
        "Cadence mode is not enabled in this conversation.",
        "info",
      );
      return;
    }
    release();
    hide();
    state = { ...state, enabled: false };
    if (state.design) state.design = clearDesignInvestigations(state.design);
    persist();
    status();
    retireGeneration();
    const expected = generation;
    void disableOwnerMode(ctx, expected)
      .catch(() => {})
      .finally(() => {
        if (generation === expected) {
          ownerControlSupported = false;
          reattach = true;
          void connection.detach().catch(() => {});
        }
      });
    ctx.ui.notify(
      "Cadence mode disabled. Accepted work, if any, continues; exit is not Cancel.",
      "info",
    );
  };
  const rebind = (ctx: ExtensionContext) => {
    context = ctx;
    const manager = ctx.sessionManager;
    ownerRevision = 0;
    ownerControlSupported = false;
    pendingDismissDiscuss = undefined;
    state = restoreCadenceMode(manager.getBranch(), ctx.cwd);
    state.design = branchDesign(ctx, state.design);
    const localControl = guard(ctx) ? readLocalOwnerControl(ctx) : undefined;
    if (localControl && "problem" in localControl) {
      state = {
        ...state,
        enabled: true,
        cwd: ctx.cwd,
        previousTools: state.previousTools.length
          ? state.previousTools
          : pi.getActiveTools().filter((n) => !ALL_CADENCE_TOOLS.includes(n)),
      };
      if (ctx.hasUI)
        ctx.ui.notify(
          "Cadence control state for this conversation could not be read; keeping Cadence readonly mode active.",
          "warning",
        );
    } else if (localControl && "state" in localControl) {
      ownerRevision = localControl.state.revision;
      const remote = localControl.state;
      state = {
        ...state,
        enabled: remote.enabled,
        cwd: remote.enabled ? ctx.cwd : state.cwd,
        design: branchDesign(ctx, remote.design),
        runId: remote.runs.at(-1) ?? state.runId,
        previousTools:
          remote.enabled && !state.previousTools.length
            ? pi.getActiveTools().filter((n) => !ALL_CADENCE_TOOLS.includes(n))
            : state.previousTools,
      };
    }
    acknowledgedUnknown = undefined;
    lastObserved = undefined;
    syncDeliverSchema(false);
    if (engaged(ctx)) engage(ctx);
    else {
      release();
      hide();
    }
  };
  const syncRunningOwner = (ctx: ExtensionContext) => {
    if (!guard(ctx)) return;
    if (!ownerRunning(ctx)) return;
    const expected = generation,
      revision = watchRevision;
    const restoring = () =>
      generation === expected && revision === watchRevision;
    void connection
      .attach(ctx.cwd)
      .then(async () => {
        if (!restoring()) return;
        const remote = await readOwnerConversation(ctx);
        if (!restoring()) return;
        if (remote) applyOwnerState(ctx, remote);
        const id = state.runId;
        const current = () => restoring() && state.runId === id && engaged(ctx);
        if (!id || !current()) return;
        const seen = await observe(ctx, id, true, current);
        if (!current() || "absent" in seen) return;
        const run = seen.run;
        if (["queued", "running"].includes(run.status)) {
          status(run.stage ? `${run.stage} · ${run.phase}` : run.phase);
          watch(ctx, run.id);
        } else if (ctx.hasUI) deliverNotice(ctx, run, false);
      })
      .catch(() => {});
  };
  let resizePreview: typeof resizeImage | undefined;
  pi.on("session_start", (event, ctx) => {
    void leave().catch(() => {});
    unsubscribe?.();
    unsubscribe = undefined;
    const manager: TrackedManager = ctx.sessionManager;
    if (event.reason !== "reload" || !guard(ctx)) releaseFile(manager);
    sessionSource = undefined;
    if (guard(ctx)) bindFile(manager);
    rebind(ctx);
    syncRunningOwner(ctx);
    if (state.enabled && !engaged(ctx) && ctx.hasUI)
      ctx.ui.notify(
        `Cadence mode is saved for this conversation but inactive here: it needs a trusted interactive Pi terminal. Ordinary tools remain available; to leave the mode, ${EXIT_HINT}.`,
        "info",
      );
    status(state.runId ? "retained work; ask for status" : "ready");
    if (ctx.mode === "tui")
      unsubscribe = ctx.ui.onTerminalInput((data) => {
        dialogGuard.input(data);
        return undefined;
      });
  });
  pi.on("session_shutdown", async (event, ctx) => {
    resizePreview = undefined;
    try {
      if (event.reason !== "reload") releaseFile(ctx.sessionManager);
      unsubscribe?.();
      unsubscribe = undefined;
      release();
      await departure(leave());
    } catch {
      /* Shutdown best effort only. */
    }
  });
  pi.on("session_before_switch", revokeConsent);
  pi.on("session_before_fork", revokeConsent);
  pi.on("session_before_tree", revokeConsent);
  pi.on("session_tree", (_event, ctx) => {
    void leave().catch(() => {});
    rebind(ctx);
    syncRunningOwner(ctx);
    status();
  });
  const resetGuard = (ctx: ExtensionContext) => {
    if (guardCalls.stopped && engaged(ctx)) engage(ctx);
    guardCalls = new CoordinatorGuard();
  };
  pi.on("turn_end", (event, ctx) => {
    if (
      engaged(ctx) &&
      !guardCalls.stopped &&
      event?.toolResults &&
      guardCalls.finish(event.toolResults, event.message)
    ) {
      activeReadonly = [];
      pi.setActiveTools([]);
      ctx.ui.notify(loopNotice(guardCalls.lastError), "warning");
    }
  });
  pi.on("agent_settled", (_event, ctx) => {
    resetGuard(ctx);
    forgetSend();
    flush(ctx);
  });
  const submitRecommendations = async (
    ctx: ExtensionContext,
    design: DesignDraft,
    revision: number,
  ) => {
    await connect(ctx, false);
    if (
      revision !== ownerRevision ||
      state.design?.id !== design.id ||
      state.design.revision + 1 !== design.revision
    )
      throw new ContractError("stale");
    await syncDesign(ctx, design);
    state.design = design;
    persist();
    return true;
  };
  pi.on("input", (event, ctx) => {
    if (!state.enabled) return;
    context = ctx;
    if (event.source !== "extension" && exiting(event.text)) {
      exit(ctx);
      return { action: "handled" as const };
    }
    if (!engaged(ctx)) return;
    if (!ctx.hasPendingMessages()) clearQueues();
    const dispatch = cadenceDispatch.getStore();
    const isInteractive = event.source === "interactive";
    const isCadenceDispatch =
      event.source === "extension" &&
      !!dispatch &&
      !dispatch.used &&
      dispatch.text === event.text;
    if (!isInteractive && !isCadenceDispatch) {
      if (event.streamingBehavior) {
        const queue =
          event.streamingBehavior === "steer" ? queuedSteers : queuedFollowUps;
        queue.push({
          authorized: false,
          behavior: event.streamingBehavior,
          text: event.text,
        });
      } else {
        pendingInput = undefined;
      }
      return undefined;
    }
    allowStart = true;
    const sendId = isCadenceDispatch ? dispatch.sendId : randomUUID();
    if (isCadenceDispatch) dispatch.used = true;
    let submitted: DesignDraft | undefined;
    let submit: PendingUserInput["submit"];
    let discussOnly = false;
    if (
      isInteractive &&
      state.design &&
      !state.design.submitted &&
      recommendsDesign(event.text)
    ) {
      const revision = ownerRevision;
      const revised = reviseDesign(state.design, state.design.answers, true);
      const design = { ...revised, next: revised.next ?? "deliver" };
      submitted = onSessionFile(ctx) ? design : undefined;
      discussOnly = design.next === "discuss";
      // Submit only when Pi delivers this input, not while it can be withdrawn.
      submit = () =>
        submitRecommendations(ctx, design, revision).catch(() => false);
    } else if (isCadenceDispatch && dispatch.design) {
      submitted = onSessionFile(ctx) ? dispatch.design : undefined;
      discussOnly = dispatch.design.next === "discuss";
    }
    const entry: PendingUserInput = {
      sendId,
      text: event.text,
      ...(submitted ? { design: submitted } : {}),
      ...(submit ? { submit } : {}),
      ...(discussOnly ? { discussOnly: true } : {}),
      ...(isCadenceDispatch ? { dispatch } : {}),
    };
    if (event.streamingBehavior) {
      const queue =
        event.streamingBehavior === "steer" ? queuedSteers : queuedFollowUps;
      queue.push({
        authorized: true,
        behavior: event.streamingBehavior,
        ...entry,
      });
    } else {
      pendingInput = entry;
    }
    return undefined;
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (!engaged(ctx)) return;
    const input = pendingInput;
    pendingInput = undefined;
    activePrompt =
      event.messageType === "user" &&
      input &&
      input.text === event.prompt &&
      (!input.dispatch || input.dispatch === cadenceDispatch.getStore())
        ? input
        : event.messageType === "user"
          ? null
          : undefined;
    const currentObserved =
      lastObserved && lastObserved.id === state.runId
        ? lastObserved
        : undefined;
    const continuable = Boolean(
      currentObserved && continuationCandidate(currentObserved),
    );
    syncDeliverSchema(continuable);
    let repoRoot: string | undefined;
    try {
      repoRoot = resolveWorkspace(ctx.cwd).root;
    } catch {
      repoRoot = undefined;
    }
    return {
      systemPrompt: `${event.systemPrompt}\n\n${INSTRUCTIONS}\n${NATIVE}${routeTable(ctx)}`,
      message: {
        customType: CONTEXT,
        content: buildCoordinatorContext({
          repoRoot,
          runs: state.runId ? [state.runId] : [],
          recent: currentObserved ? [currentObserved] : [],
          continuable,
          proposal: null,
          design: activePrompt?.design ?? state.design,
          surface: "native",
        }),
        display: false,
      },
    };
  });
  pi.on("agent_start", (_event, ctx) => {
    if (engaged(ctx)) send ??= beginSend(ctx);
  });
  pi.on("message_start", (event, ctx) => {
    if (typeof send?.delivery === "function") boundSend(ctx);
    if (event.message.role === "custom" || event.message.role === "user")
      startingMessage = event.message;
    if (event.message.role !== "user" || !engaged(ctx)) return;
    const user = event.message;
    const deliveredText = () =>
      typeof user.content === "string"
        ? user.content
        : user.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("");
    resetGuard(ctx);
    send = beginSend(ctx);
    const text = deliveredText();
    let matched = activePrompt;
    activePrompt = undefined;
    if (matched === undefined) {
      const take = (queue: QueuedEntry[]) => {
        const idx = queue.findIndex((item) => item.text === text);
        if (idx < 0) return undefined;
        // Drop any withdrawn/skipped entries ahead of the delivered FIFO entry.
        const [item] = queue.splice(0, idx + 1).slice(-1);
        return item;
      };
      const queued = take(queuedSteers) ?? take(queuedFollowUps);
      // Pi provides no sender identity at message_start. If a withdrawn user
      // input and an extension's identical queued text are indistinguishable,
      // neither can furnish affirmative consent.
      if (
        queued?.authorized &&
        !queuedSteers.some((item) => !item.authorized && item.text === text) &&
        !queuedFollowUps.some((item) => !item.authorized && item.text === text)
      )
        matched = queued;
    }
    if (matched && matched.text === text) {
      send.sendId = matched.sendId;
      send.designSync = matched.submit?.();
      send.discussOnly = matched.discussOnly;
      if (!matched.dispatch?.design) {
        send.imageModel = imageModelForSend(text);
        if (send.imageModel)
          send.matchesImageSend = () => text === deliveredText();
      }
      if (matched.design && send.delivery !== "unbound") {
        send.confirmed = matched.design;
        send.matchesSubmission = () => matched.text === deliveredText();
      }
    }
    if (!matched?.design && state.design?.imageGrant) {
      const revoked = reviseDesign(
        state.design,
        state.design.answers,
        state.design.submitted,
        { revokeImageGrant: true },
      );
      state.design = revoked;
      persist();
      if (connection.client && ownerControlSupported) {
        const expected = generation;
        const prior = send.designSync;
        send.designSync = (async () => {
          if (prior && !(await prior)) return false;
          if (generation !== expected) return false;
          try {
            await syncDesign(ctx, revoked, false, { revokeImageGrant: true });
            return true;
          } catch {
            return false;
          }
        })();
      }
    }
    if (
      !send.discussOnly &&
      state.design?.submitted &&
      state.design.next === "discuss"
    ) {
      const staleDiscuss = state.design;
      state.design = undefined;
      pendingDismissDiscuss = {
        id: staleDiscuss.id,
        revision: staleDiscuss.revision,
      };
      persist();
      if (connection.client && ownerControlSupported) {
        const clearRev = ownerRevision;
        const expected = generation;
        send.designSync = clearDiscussDesign(
          ctx,
          staleDiscuss,
          clearRev,
          expected,
        ).catch(() => true);
      }
    }
  });
  pi.on("context_with_system", async (event, ctx) => {
    if (!engaged(ctx)) return;
    resizePreview ??= cachedPreviewResize(resizeImage);
    const messages = await projectToolImages(
      event.messages,
      {
        ...pi.getSettings().images,
        supportsImages: ctx.model?.input?.includes("image"),
        limits: ctx.model?.inputLimits?.images,
      },
      resizePreview,
      ctx.signal,
    );
    if (messages !== event.messages) return { messages };
  });
  pi.on("context", (event, ctx) => {
    if (typeof send?.delivery === "function") boundSend(ctx);
    const isKind = (m: unknown, kind: string) => {
      const o = m as { role?: unknown; customType?: unknown };
      return o.role === "custom" && o.customType === kind;
    };
    const ours = (m: unknown) => isKind(m, CONTEXT) || isKind(m, READY);
    let lastContext = -1;
    let lastReady = -1;
    let lastTurn = -1;
    event.messages.forEach((m, i) => {
      if (isKind(m, CONTEXT)) lastContext = i;
      else if (isKind(m, READY)) lastReady = i;
      else {
        const role = (m as { role?: unknown }).role;
        if (role === "user" || role === "assistant") lastTurn = i;
      }
    });
    if (lastContext < 0 && lastReady < 0) return undefined;
    if (!engaged(ctx))
      return { messages: event.messages.filter((m) => !ours(m)) };
    const kept = new Set<number>();
    if (lastContext >= 0) kept.add(lastContext);
    if (lastReady >= 0 && (lastReady > lastTurn || lastContext < 0))
      kept.add(lastReady);
    return {
      messages: event.messages.filter((m, i) => !ours(m) || kept.has(i)),
    };
  });
  pi.on("tool_call", (event, ctx) =>
    engaged(ctx) && guardCalls.stopped
      ? {
          block: true,
          terminate: true,
          reason: loopNotice(guardCalls.lastError),
        }
      : engaged(ctx) &&
          !TOOLS.includes(event.toolName) &&
          !activeReadonly.includes(event.toolName)
        ? {
            block: true,
            reason: `Cadence uses readonly project tools and coordinated service execution. Use read/grep/find/ls or cadence_* tools; to edit files directly or run shell commands, leave Cadence (${EXIT_HINT}).`,
          }
        : undefined,
  );
  const coordinatorInput = <T>(
    name: string,
    input: unknown,
    read: () => T,
  ): T => {
    try {
      return read();
    } catch (error) {
      if (error instanceof WorkflowInputError)
        return guardCalls.reject(name, input, error.message);
      throw error;
    }
  };
  const editDesign = async (ctx: ExtensionContext, check: () => void) => {
    for (;;) {
      check();
      const d = state.design;
      if (!d) throw new ContractError("stale");
      const valid = () => {
        check();
        if (state.design !== d) throw new ContractError("stale");
      };
      const rows = d.questions.filter((q) => available(q, d.answers));
      const labels = rows.map(
        (q) =>
          `${q.question} · ${
            answerText(
              q,
              d.answers.find((a) => a.question === q.id),
            ) ?? "…"
          }`,
      );
      const submit =
        d.next === "discuss"
          ? "Submit choices and continue discussion (use recommendations for unanswered)"
          : "Submit choices and start implementation (use recommendations for unanswered)";
      const imageLine = designImageAuthorizationLine(d);
      const revokeImage =
        imageLine && !d.submitted && d.imageGrant
          ? `Remove image authorization (${d.imageGrant.imageModel.provider}/${d.imageGrant.imageModel.model})`
          : undefined;
      const selected = await ctx.ui.select(
        imageLine ? `Design choices\n${imageLine}` : "Design choices",
        [
          ...labels,
          submit,
          "Use all recommendations",
          ...(revokeImage ? [revokeImage] : []),
        ],
      );
      valid();
      if (!selected) return;
      if (revokeImage && selected === revokeImage) {
        const revised = reviseDesign(d, d.answers, false, {
          revokeImageGrant: true,
        });
        await syncDesign(ctx, revised, false, { revokeImageGrant: true });
        valid();
        state.design = revised;
        if (send) {
          send.imageModel = undefined;
          send.matchesImageSend = undefined;
        }
        persist();
        continue;
      }
      if (selected === "Use all recommendations") {
        const answers = selectDesign(d.questions, [], true);
        const revised = reviseDesign(d, answers, false);
        await syncDesign(ctx, revised);
        valid();
        state.design = revised;
        persist();
        continue;
      }
      if (selected === submit) {
        const revised = reviseDesign(d, d.answers, true);
        const design = { ...revised, next: revised.next ?? "deliver" };
        await syncDesign(ctx, design);
        valid();
        state.design = design;
        persist();
        return { design, confirmed: onSessionFile(ctx) ? design : undefined };
      }
      const q = rows[labels.indexOf(selected)];
      if (!q) throw new ContractError("invalid");
      const options = q.options.map(
        (o) =>
          `${o.label}${o.id === q.recommended ? " (recommended)" : ""} — ${o.cost}`,
      );
      const other = "Other idea…";
      const picked = await ctx.ui.select(
        `${q.question}\n${q.reason}\nAcceptance: ${q.acceptance}`,
        [...options, other, "Back"],
      );
      valid();
      if (!picked || picked === "Back") continue;
      const a =
        picked === other
          ? {
              question: q.id,
              other:
                (await ctx.ui.input(q.question, "Other idea"))?.trim() || "",
            }
          : { question: q.id, option: q.options[options.indexOf(picked)].id };
      valid();
      if ("other" in a && !a.other) continue;
      const nextAnswers = [
        ...d.answers.filter((old) => old.question !== q.id),
        a,
      ];
      const revised = decodeDesign(reviseDesign(d, nextAnswers, false));
      await syncDesign(ctx, revised);
      valid();
      state.design = revised;
      persist();
    }
  };
  pi.registerCommand("cadence", {
    description:
      "Enable Cadence for this conversation: /cadence [goal | design | status | exit]. Stays on until you leave.",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (EXIT_ARGS.has(trimmed.toLowerCase())) {
        exit(ctx);
        return;
      }
      if (!guard(ctx)) {
        if (ctx.hasUI)
          ctx.ui.notify(
            "Cadence mode needs a trusted interactive Pi terminal.",
            "info",
          );
        return;
      }
      if (trimmed.toLowerCase() === "status") {
        if (!state.runId) {
          ctx.ui.notify(
            state.enabled
              ? "Cadence mode is ON; no workflow run recorded yet."
              : "Cadence mode is OFF; no workflow run recorded.",
            "info",
          );
          return;
        }
        try {
          const seen = await observe(ctx, state.runId);
          ctx.ui.notify(
            "absent" in seen
              ? `Run ${state.runId} is not known to the owner.`
              : summarize(seen.run),
            "info",
          );
        } catch {
          ctx.ui.notify(
            `Could not observe workflow ${state.runId}; check the project connection.`,
            "warning",
          );
        }
        return;
      }
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        if (ctx.hasUI)
          ctx.ui.notify(
            "Cadence: wait until Pi is idle, then enter /cadence again.",
            "info",
          );
        return;
      }
      context = ctx;
      allowStart = true;
      if (state.enabled) reattach = true;
      else {
        state = {
          ...idle(),
          enabled: true,
          cwd: ctx.cwd,
          runId: state.runId,
          design: state.design,
          previousTools: pi
            .getActiveTools()
            .filter((n) => !ALL_CADENCE_TOOLS.includes(n)),
        };
        persist();
      }
      engage(ctx);
      status();
      const expected = generation;
      if (connection.client && ownerControlSupported) {
        await syncFromOwner(ctx, ownerRevision);
      } else {
        entryRevision = ownerRevision;
        if (ownerRunning(ctx)) await ensureAttached(ctx);
      }
      if (generation !== expected || !state.enabled) return;
      if (trimmed === "design") {
        if (!state.design) {
          ctx.ui.notify(
            "No active design choices in this conversation.",
            "info",
          );
          return;
        }
        await changingSend(ctx, async (claim) => {
          await connect(ctx, false);
          claim.assertCurrent();
          const submission = await editDesign(ctx, claim.assertCurrent);
          if (!submission) return;
          claim.assertCurrent();
          const text = designSummary(submission.design);
          cadenceDispatch.run(
            { sendId: randomUUID(), text, design: submission.design },
            () => pi.sendUserMessage(text, { expandPromptTemplates: false }),
          );
        });
        return;
      }
      pi.sendMessage(
        {
          customType: "cadence-mode",
          content: `Cadence mode is ON for this conversation until you explicitly leave it (${EXIT_HINT}).`,
          display: true,
        },
        { triggerTurn: false },
      );
      if (trimmed)
        cadenceDispatch.run({ sendId: randomUUID(), text: trimmed }, () =>
          pi.sendUserMessage(trimmed, { expandPromptTemplates: false }),
        );
      else
        pi.sendMessage(
          {
            customType: READY,
            content: `${INSTRUCTIONS}\n${NATIVE}\nCadence mode is enabled. Continue the current goal if clear; otherwise ask what the user wants to accomplish. Do not start implementation merely because mode was enabled.`,
            display: false,
          },
          { triggerTurn: true },
        );
    },
  });
  pi.registerTool({
    name: "cadence_knowledge",
    constrainedSampling: PREFER_STRICT,
    label: "Recheck investigation",
    description:
      "Recheck a retained investigation by UUID ({ investigation }) against its cited sources to reuse the recorded answer. For reading project files, docs, or configs, use read/grep/find/ls directly.",
    parameters: KNOWLEDGE_PARAMETERS,
    prepareArguments: (raw) =>
      guardCalls.prepare("cadence_knowledge", raw, knowledgeToolInput),
    async execute(callId, input, _signal, _update, ctx) {
      active(ctx);
      const source = guardCalls.prepare(
        "cadence_knowledge",
        input,
        knowledgeToolInput,
      );
      guardCalls.observeCall("cadence_knowledge", source, callId);
      await connect(ctx, false);
      const observed = value(
        await client().workbenchRead({ kind: "project-knowledge", source }),
      );
      if (observed.kind !== "file" || observed.path !== "project-knowledge")
        throw new ContractError("invalid");
      return result(observed.text);
    },
  });
  pi.registerTool({
    name: "cadence_design",
    label: "Design choices",
    description:
      'Show one editable batch of material product decisions, option costs, recommendations and acceptance. Set next: "discuss" to continue discussing after choices, or omit / "deliver" to start implementation right after submission.',
    parameters: DESIGN_PARAMETERS,
    prepareArguments: normalizeDesignToolInput,
    async execute(callId, input, signal, _update, ctx) {
      guardCalls.observeCall("cadence_design", input, callId);
      return changingSend(ctx, async (claim) => {
        active(ctx);
        const check = () => {
          claim.assertCurrent();
          if (signal?.aborted) throw new ContractError("stale");
        };
        check();
        const draft = coordinatorInput("cadence_design", input, () =>
          newDesign(randomUUID(), input, state.design, Date.now(), [
            ...(boundSend(ctx)?.investigations ?? []),
          ]),
        );
        if (draft.next !== "discuss" && send?.imageModel === null)
          throw new Error(INVALID_IMAGE_DIRECTIVE);
        await connect(ctx, false);
        check();
        const entry = ctx.sessionManager.getLeafId();
        if (!entry) throw new ContractError("stale");
        draft.anchor = { session: ctx.sessionManager.getSessionId(), entry };
        if (
          draft.next !== "discuss" &&
          send?.sendId &&
          send.imageModel &&
          boundSend(ctx) === send &&
          send.matchesImageSend?.()
        ) {
          draft.imageGrant = createDesignImageGrant(
            draft.id,
            send.sendId,
            send.imageModel,
          );
        }
        if (send && send.revision !== ownerRevision)
          throw new ContractError("stale");
        await syncDesign(ctx, draft, true);
        check();
        state.design = draft;
        persist();
        const submitted = await editDesign(ctx, check);
        check();
        if (send && submitted && state.design) {
          send.confirmed = submitted.confirmed;
          send.discussOnly = state.design.next === "discuss";
        }
        return result(
          submitted && state.design
            ? state.design.next === "discuss"
              ? 'User submitted the design for discussion (next: "discuss"). Continue discussing without calling cadence_deliver.\n' +
                designSummary(state.design)
              : "User submitted the design. Proceed straight to cadence_deliver.\n" +
                designSummary(state.design)
            : "Draft saved. The user can resume with /cadence design. End this turn.",
        );
      });
    },
  });
  pi.registerTool({
    name: "cadence_research",
    label: "Investigate project",
    description:
      "Delegate broad, multi-module, or parallel readonly investigations to subagents (up to 4 concurrently); returns each question's recorded answer and investigation identity. For quick targeted lookups in the project, use read/grep/find/ls directly. No code editing or task UI.",
    parameters: RESEARCH_PARAMETERS,
    prepareArguments: prepareResearchArguments,
    async execute(callId, input, signal, update, ctx) {
      const asked = coordinatorInput("cadence_research", input, () =>
        researchInput(input),
      );
      guardCalls.observeCall("cadence_research", asked, callId);
      const origin = send;
      return changingSend(ctx, async (claim) => {
        let answers = boundSend(ctx)?.investigations;
        await connect(ctx);
        claim.assertCurrent();
        const notice = await requireSettledRun(ctx, claim);
        const model = value(
          await client().models(undefined, conversation(ctx)),
        ).version;
        const commandId = randomUUID(),
          before = state.runId;
        let sent = false,
          response: WorkflowResponse;
        try {
          response = await request(
            ctx,
            { action: "research", ...asked, model },
            commandId,
            () => {
              if (signal?.aborted) throw new ContractError("stale");
              if (answers && !onSessionFile(ctx)) answers = undefined;
              state.runId = commandId;
              persist();
              sent = true;
            },
            claim,
          );
        } catch (error) {
          if (
            generation === claim.generation &&
            (!sent || definite(error)) &&
            state.runId === commandId
          ) {
            state.runId = before;
            persist();
            if (
              error instanceof CadenceRefusal &&
              error.code === "invalid" &&
              error.detail
            )
              return guardCalls.reject("cadence_research", input, error.detail);
          }
          throw error;
        }
        if (response.type !== "run") throw new ContractError("invalid");
        status("research");
        const expected = generation;
        let run = response.run;
        while (
          ["queued", "running"].includes(run.status) &&
          !signal?.aborted &&
          generation === expected &&
          send === origin
        ) {
          update?.(
            result(
              `Investigating: ${run.goal}\n${run.steps.map((s) => `${s.kind} ${s.id}: ${s.status}`).join("\n")}\nSubagents are listed in Pi's agent panel.`,
            ),
          );
          await new Promise((resolve) => setTimeout(resolve, 1000));
          if (generation !== expected || send !== origin || signal?.aborted)
            break;
          const seen = await observe(ctx, run.id);
          if (generation !== expected) break;
          if ("absent" in seen) throw new ContractError("unavailable");
          run = seen.run;
        }
        claim.assertCurrent();
        status("ready");
        if (signal?.aborted && ["running", "queued"].includes(run.status))
          watch(ctx, run.id);
        if (answers && !signal?.aborted)
          for (const id of recordedInvestigations([run])) answers.add(id);
        return {
          ...result(`${notice}${summarize(run)}`),
          details: {
            runId: run.id,
            steps: run.steps.map(({ id, childRunId }) => ({
              stepId: id,
              childRunId,
            })),
          },
        };
      });
    },
  });
  const deliverToolDef = {
    name: "cadence_deliver",
    label: "Deliver implementation",
    description:
      "Validate and immediately start background implementation, verification, and agreed delivery under the persistent owner. Provide goal and structured Markdown spec (optional checks, delivery, installs, limits); the owner auto-derives builds, dependency links, test commands, and submitted design choices. Once accepted, report the started status and end your turn immediately without polling cadence_status.",
    parameters: deliverParameters({ continuable: false }) as TSchema,
    prepareArguments: (raw: unknown) =>
      guardCalls.prepare("cadence_deliver", raw, preparePlanArguments),
    async execute(
      callId: string,
      input: unknown,
      signal: AbortSignal | undefined,
      _update: unknown,
      ctx: ExtensionContext,
    ) {
      active(ctx);
      guardCalls.observeCall("cadence_deliver", input, callId);
      const origin = send;
      if (!origin?.sendId)
        throw new Error(
          "Cadence delivery requires a direct user request in this session; nothing was started.",
        );
      const sendId = origin.sendId;
      if (origin.discussOnly)
        throw new Error(
          'This design batch was submitted for discussion (next: "discuss"). Continue discussing without starting implementation.',
        );
      if (origin.deliveryClaimed)
        throw new Error(
          "A delivery was already started or attempted for this message. Use cadence_status to observe it.",
        );
      if (origin.imageModel === null) throw new Error(INVALID_IMAGE_DIRECTIVE);
      const commandId = deriveDeliveryRunId(sendId);
      return changingSend(ctx, async (claim) => {
        if (origin.revision !== ownerRevision) throw new ContractError("stale");
        if (state.design && !state.design.submitted)
          throw new Error(
            "Design choices are open. Wait for the user to submit /cadence design.",
          );
        const bound = boundSend(ctx);
        const confirmed =
          bound?.confirmed === state.design ? bound?.confirmed : undefined;
        const design = state.design;
        const deliverDesign =
          design?.submitted && design.next === "deliver" ? design : undefined;
        let imageGrant: ImageGrant | undefined;
        if (origin.imageModel) {
          imageGrant = {
            sendId,
            imageModel: origin.imageModel,
          };
        } else if (deliverDesign && confirmed?.imageGrant) {
          imageGrant = {
            sendId,
            imageModel: confirmed.imageGrant.imageModel,
            design: {
              id: confirmed.id,
              revision: confirmed.revision,
              originSendId: confirmed.imageGrant.sendId,
              digest: confirmed.imageGrant.digest,
            },
          };
        }
        const workspaceRoot = resolveWorkspace(ctx.cwd).root;
        const plan = coordinatorInput("cadence_deliver", input, () => {
          const normalized = normalizeDeliverArguments(input);
          const boundDesign = deliverDesign
            ? bindSubmittedDesignForDelivery(normalized, deliverDesign)
            : undefined;
          const targetBranch =
            observeCheckoutSummary(workspaceRoot)?.branchRef ?? undefined;
          return workflowProposalInput(
            boundDesign ? boundDesign.args : normalized,
            {
              projectChecks: (extra) =>
                projectChecks(projectConfig(workspaceRoot), extra),
              ...(boundDesign
                ? {
                    answers: boundDesign.answers,
                    submittedDesign: boundDesign.submittedDesign,
                  }
                : {}),
              ...(targetBranch ? { targetBranch } : {}),
              design: confirmed?.investigations,
              current: [...(bound?.investigations ?? [])],
            },
          );
        });
        origin.deliveryClaimed = true;
        const before = { runId: state.runId, design: state.design };
        let sent = false;
        try {
          await connect(ctx);
          claim.assertCurrent();
          const currentDesign = state.design;
          if (
            signal?.aborted ||
            currentDesign?.id !== design?.id ||
            currentDesign?.revision !== design?.revision ||
            ((confirmed?.investigations || bound?.investigations.size) &&
              !onSessionFile(ctx))
          )
            throw new ContractError("stale");
          const notice = await requireSettledRun(ctx, claim);
          const model = value(
            await client().models(undefined, conversation(ctx)),
          ).version;
          const started = await request(
            ctx,
            {
              action: "deliver",
              plan,
              model,
              ...(imageGrant ? { imageGrant } : {}),
            },
            commandId,
            () => {
              if (
                signal?.aborted ||
                (imageGrant &&
                  (boundSend(ctx) !== origin ||
                    (imageGrant.design
                      ? origin.confirmed !== deliverDesign
                      : !origin.matchesImageSend?.())))
              )
                throw new ContractError("stale");
              state.runId = commandId;
              persist();
              sent = true;
            },
            claim,
            deliverDesign || pendingDismissDiscuss
              ? {
                  ...(deliverDesign
                    ? {
                        consumedDesign: {
                          id: deliverDesign.id,
                          revision: deliverDesign.revision,
                        },
                      }
                    : {}),
                  ...(pendingDismissDiscuss
                    ? { dismissedDesign: pendingDismissDiscuss }
                    : {}),
                }
              : undefined,
          );
          if (started.type !== "run") throw new ContractError("invalid");
          state.runId = started.run.id;
          lastObserved = started.run;
          syncDeliverSchema(false);
          pendingDismissDiscuss = undefined;
          if (
            design &&
            state.design?.id === design.id &&
            state.design.revision === design.revision
          ) {
            state.design = undefined;
            if (send) send.confirmed = undefined;
          }
          persist();
          status("executing");
          watch(ctx, started.run.id);
          return result(
            `${notice}Accepted and started. Implementation, verification and agreed delivery are now queued/running in the background under the persistent owner (${started.run.id}). Report this started status to the user and end your turn immediately — do NOT poll cadence_status or wait for completion.\nCadence remains enabled. Closing/switching the conversation does not cancel this work.`,
          );
        } catch (error) {
          if (generation === claim.generation && (!sent || definite(error))) {
            origin.deliveryClaimed = false;
            if (state.runId === commandId) {
              state.runId = before.runId;
              state.design = before.design;
              persist();
            }
            if (
              error instanceof CadenceRefusal &&
              error.effect === "none" &&
              error.code === "invalid" &&
              error.detail
            )
              return guardCalls.reject("cadence_deliver", input, error.detail);
          }
          throw error;
        }
      });
    },
  };
  syncDeliverSchema = (continuable: boolean) => {
    if (continuable === deliverContinuable) return;
    deliverContinuable = continuable;
    deliverToolDef.parameters = deliverParameters({ continuable });
    pi.registerTool(deliverToolDef);
  };
  pi.registerTool(deliverToolDef);
  pi.registerTool({
    name: "cadence_amend_epic",
    label: "Stage Epic amendment draft",
    prepareArguments: (raw) =>
      guardCalls.prepare("cadence_amend_epic", raw, prepareAmendEpicArguments),
    description:
      "Stage an immutable plan amendment draft for a paused cadence-epic/2 run (never applies or starts execution directly; the user confirms explicitly). Use incremental operations (insert/update/remove/move by milestoneId) and/or top-level changes. Omit runId to target the current paused Epic automatically.",
    parameters: AMEND_EPIC_PARAMETERS,
    async execute(callId, raw, signal, _update, ctx) {
      active(ctx);
      const prepared = guardCalls.prepare(
        "cadence_amend_epic",
        raw,
        prepareAmendEpicArguments,
      );
      guardCalls.observeCall("cadence_amend_epic", prepared, callId);
      const targetId = prepared.runId ?? state.runId;
      if (!targetId) {
        return guardCalls.reject(
          "cadence_amend_epic",
          prepared,
          "No paused Epic run is active in this conversation. Pause a cadence-epic/2 run first.",
        );
      }
      const seen = await observe(ctx, targetId);
      if ("absent" in seen) {
        return guardCalls.reject(
          "cadence_amend_epic",
          prepared,
          `Run ${targetId} was not found on the owner.`,
        );
      }
      const run = seen.run;
      if (!run.epic) {
        return guardCalls.reject(
          "cadence_amend_epic",
          prepared,
          `Run ${targetId} is not a rolling-wave Epic run.`,
        );
      }
      if (run.epic.schema !== "cadence-epic/2") {
        return guardCalls.reject(
          "cadence_amend_epic",
          prepared,
          `Run ${targetId} uses legacy schema ${run.epic.schema ?? "cadence-epic/1"} (read-only); cadence_amend_epic requires cadence-epic/2.`,
        );
      }
      if (run.status !== "paused") {
        return guardCalls.reject(
          "cadence_amend_epic",
          prepared,
          `Run ${targetId} must be paused before drafting an amendment (current status: ${run.status}).`,
        );
      }
      await connect(ctx, false, true);
      if (!connection.client || !connection.session)
        throw new ContractError("unavailable");
      const epoch = connection.session.epoch;
      const reply = await connection.client.workbenchCommand(
        {
          kind: "workflow",
          commandId: randomUUID(),
          epoch,
          request: {
            action: "amend-draft",
            runId: targetId,
            baseRevision: run.epic.contractRevision ?? 1,
            baseContractDigest: run.epic.contractDigest,
            summary: prepared.summary,
            ...(prepared.operations ? { operations: prepared.operations } : {}),
            ...(prepared.goal !== undefined ? { goal: prepared.goal } : {}),
            ...(prepared.globalSpec !== undefined
              ? { globalSpec: prepared.globalSpec }
              : {}),
            ...(prepared.nonGoals !== undefined
              ? { nonGoals: prepared.nonGoals }
              : {}),
            ...(prepared.checks !== undefined
              ? { checks: prepared.checks }
              : {}),
            ...(prepared.installs !== undefined
              ? { installs: prepared.installs }
              : {}),
            ...(prepared.limits !== undefined
              ? { limits: prepared.limits }
              : {}),
          },
        },
        signal,
      );
      if (reply.kind === "error") {
        return guardCalls.reject(
          "cadence_amend_epic",
          prepared,
          reply.error.detail ??
            `Amendment draft refused (${reply.error.code}).`,
        );
      }
      const amendRead = await connection.client.workbenchRead(
        { kind: "workflow-amendment", id: targetId },
        signal,
      );
      const amendView =
        amendRead.kind === "ok" && amendRead.value.kind === "workflow-amendment"
          ? amendRead.value.amendment
          : undefined;
      return result(
        JSON.stringify(
          {
            runId: targetId,
            draftDigest: amendView?.pending?.draftDigest ?? null,
            baseRevision: run.epic.contractRevision ?? 1,
            targetRevision: (run.epic.contractRevision ?? 1) + 1,
            summary: prepared.summary,
            diff: amendView?.diff ?? null,
            notice:
              "Amendment draft staged for user confirmation. Open workflow details or confirm in WebUI to Apply & Resume, Apply (stay paused), or Dismiss. End this turn without applying or starting work.",
          },
          null,
          2,
        ),
      );
    },
  });
  pi.registerTool({
    name: "cadence_status",
    label: "Observe workflow",
    prepareArguments: (raw) =>
      guardCalls.prepare("cadence_status", raw, statusToolInput),
    description:
      "Read actual workflow progress, milestones/waves summary, inlined continuation candidates, and active design for the current run or one specified runId. Never starts work.",
    parameters: STATUS_PARAMETERS,
    async execute(callId, raw, _signal, _update, ctx) {
      active(ctx);
      const input = guardCalls.prepare("cadence_status", raw, statusToolInput);
      guardCalls.observeCall("cadence_status", input, callId);
      const activeDesign = branchDesign(ctx, state.design);
      const designBlock = activeDesign
        ? `\n\nActive design:\n${designSummary(activeDesign)}`
        : "";
      const id =
        input.runId === undefined ? state.runId : decodeId(input.runId);
      if (!id)
        return result(
          `Cadence is enabled; no run yet. Continue clarifying the goal.${designBlock || "\nNo active design choices."}`,
        );
      const seen = await observe(ctx, id);
      if ("absent" in seen) {
        if (id !== state.runId)
          return result(
            `Run ${id} is not known to this owner. Current selection was not changed.${designBlock}`,
          );
        status("ready");
        return result(`${forget(id)}Continue normally.${designBlock}`);
      }
      const run = seen.run;
      if (id === state.runId && ["running", "queued"].includes(run.status))
        watch(ctx, run.id);
      if (id === state.runId && run.status === "unknown")
        acknowledgedUnknown = run.id;
      return result(
        `${summarize(run)}${run.status === "unknown" && id === state.runId ? "\nThis explicit observation is recorded: research or a new delivery may now continue. A new delivery observes the current files; nothing about this run is assumed." : ""}${designBlock}`,
      );
    },
  });
  pi.registerTool({
    name: "cadence_step",
    label: "Read step detail",
    prepareArguments: (raw) =>
      guardCalls.prepare("cadence_step", raw, stepToolInput),
    description:
      "Read one workflow step's paginated retained result (1-based page, defaulting to 1) or worker transcript (transcript: true) by exact { runId, stepId }. Never starts work.",
    parameters: STEP_PARAMETERS,
    async execute(callId, raw, _signal, _update, ctx) {
      active(ctx);
      const input = guardCalls.prepare("cadence_step", raw, stepToolInput);
      guardCalls.observeCall("cadence_step", input, callId);
      const id = input.runId;
      const seen = await observe(ctx, id);
      if (
        "absent" in seen ||
        (!seen.run.steps.some((s) => s.id === input.stepId) &&
          !(seen.run.stepsBefore ?? 0))
      )
        throw new Error(
          `Step ${input.stepId} does not belong to run ${id}. Supply the exact runId and stepId from cadence_research or cadence_status; no other run was searched.`,
        );
      await connect(ctx, false, true);
      if (input.transcript) {
        const t = value(
          await client().workbenchRead({
            kind: "workflow-transcript",
            id,
            stepId: input.stepId,
            ...(input.page ? { page: input.page } : {}),
          }),
        );
        if (
          t.kind !== "workflow-transcript" ||
          t.runId !== id ||
          t.stepId !== input.stepId
        )
          throw new ContractError("invalid");
        return result(transcriptText(t.turn));
      }
      const requestedPage = input.page ?? 1;
      const detail = value(
        await client().workbenchRead({
          kind: "workflow-detail",
          id,
          stepId: input.stepId,
          page: requestedPage,
        }),
      );
      if (
        detail.kind !== "file" ||
        detail.path !== `workflow/${id}/${input.stepId}`
      )
        throw new ContractError("invalid");
      const actualPage = detail.page ?? requestedPage;
      const totalPages = detail.totalPages ?? 1;
      const pageHash = createHash("sha256").update(detail.text).digest("hex");
      const snapshots = send?.stepSnapshots;
      const key = `${id}:${input.stepId}`;
      let refreshed = false;
      if (snapshots) {
        const prev = snapshots.get(key);
        if (prev) {
          if (
            prev.totalPages !== totalPages ||
            (prev.pageHashes.has(actualPage) &&
              prev.pageHashes.get(actualPage) !== pageHash)
          ) {
            refreshed = true;
            prev.totalPages = totalPages;
            prev.pageHashes.clear();
          }
          prev.pageHashes.set(actualPage, pageHash);
        } else {
          snapshots.set(key, {
            totalPages,
            pageHashes: new Map([[actualPage, pageHash]]),
          });
        }
      }
      const header = refreshed
        ? "[Note: underlying step output changed since an earlier read in this turn.]\n"
        : "";
      const footer =
        totalPages > 1
          ? `\n[Page ${actualPage}/${totalPages}${actualPage < totalPages ? `; call cadence_step({ runId, stepId, page: ${actualPage + 1} }) for more` : ""}]`
          : "";
      return result(`${header}${detail.text}${footer}`);
    },
  });
  pi.registerTool({
    name: "cadence_cancel",
    label: "Cancel workflow",
    description:
      "Only on an explicit user request, request cancellation of the current workflow. No rollback, cleanup or inferred closure.",
    parameters: Type.Object({}),
    async execute(_id, _input, signal, _update, ctx) {
      active(ctx);
      const runId = state.runId;
      if (!runId) return result("No active workflow.");
      const expected = consentEpoch;
      const seen = await observe(ctx, runId);
      if (consentEpoch !== expected || signal?.aborted || runId !== state.runId)
        throw new ContractError("stale");
      if ("absent" in seen) return result("No active workflow.");
      const executionId = seen.run.epic?.activeExecutionId;
      if (
        !(await confirm(
          ctx,
          "Cancel current workflow?",
          `Request Stop for ${runId} and retain actual files/results. This does not reset or undo edits. Cadence mode remains enabled.`,
          "Keep running",
          "Request cancellation",
        ))
      )
        return result("Cancellation not requested.");
      const check = () => {
        if (consentEpoch !== expected || signal?.aborted)
          throw new ContractError("stale");
      };
      check();
      const r = await request(
        ctx,
        { action: "cancel", runId, ...(executionId ? { executionId } : {}) },
        undefined,
        check,
      );
      if (r.type !== "run") throw new ContractError("invalid");
      if (["running", "queued"].includes(r.run.status)) watch(ctx, r.run.id);
      return result(
        `Cancellation requested; closure is not yet implied.\n${summarize(r.run)}`,
      );
    },
  });
  pi.registerTool({
    name: "cadence_model",
    label: "Remember Cadence model",
    description:
      "Change this conversation's Cadence model through a real user selection; remember it as the default for new conversations. Accepted runs keep their original model.",
    parameters: Type.Object({}),
    async execute(_id, _input, _signal, _update, ctx) {
      active(ctx);
      const expected = consentEpoch,
        location = conversation(ctx);
      const current = () => {
        active(ctx);
        if (consentEpoch !== expected) throw new ContractError("stale");
      };
      await connect(ctx, false);
      current();
      const catalog = value(await client().models(undefined, location, true));
      current();
      const models = catalog.entries.filter(
        (m) => m.eligibility === "candidate" && m.api,
      );
      const labels = models.map((m) => `${m.provider}/${m.model} (${m.api})`);
      const selected = await pick(
        ctx,
        "Cadence model (this conversation; default for new conversations)",
        labels,
      );
      current();
      if (!selected) return result("Model unchanged.");
      const model = models[labels.indexOf(selected)];
      const thinking = await pick(
        ctx,
        "Thinking",
        model.thinking.filter((t) => t.selectable).map((t) => t.level),
      );
      current();
      if (!thinking) return result("Model unchanged.");
      const choice: ModelSelector = decodeModelSelector({
        provider: model.provider,
        model: model.model,
        api: model.api,
        thinking,
      });
      value(
        await client().chooseModel(
          {
            expected: catalog.version,
            choice,
          },
          location,
        ),
      );
      value(
        await client().workbenchCommand({
          kind: "cadence-preferences-save",
          commandId: randomUUID(),
          epoch: catalog.version.epoch,
          defaultModel: choice,
          replaceCorrupt: true,
        }),
      );
      current();
      warnedPreferences = false;
      persist();
      return result(
        "Cadence model preference saved. It does not copy credentials or change an already accepted run.",
      );
    },
  });
}
