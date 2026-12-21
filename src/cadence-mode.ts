/** Persistent, branch-aware conversation mode. No execution owner lives in Pi. */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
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
  getMarkdownTheme,
  type MessageStartEvent,
  type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Key,
  Markdown,
  matchesKey,
  Text,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { CADENCE_INSTRUCTIONS as INSTRUCTIONS } from "./cadence-instructions.ts";
import { CadencePreferences } from "./cadence-preferences.ts";
import {
  liveFileKey,
  type SessionFileProof,
  sessionFileSource,
  witnessFirstAppend,
  writtenMessage,
} from "./conversation-identity.ts";
import {
  buildCoordinatorContext,
  continuationStatus,
  readableProposal,
} from "./coordinator-context.ts";
import {
  CoordinatorGuard,
  loopNotice,
  nativeStatusToolInput,
} from "./coordinator-status.ts";
import {
  DESIGN_PARAMETERS,
  KNOWLEDGE_PARAMETERS,
  knowledgeToolInput,
  PLAN_PARAMETERS,
  PREFER_STRICT,
  preparePlanArguments,
  RESEARCH_PARAMETERS,
} from "./coordinator-tools.ts";
import {
  departure,
  NativeConnection,
  projectStopCommand,
} from "./native-client.ts";
import { commandTerminalInput } from "./native-command-input.ts";
import {
  answerText,
  available,
  clearDesignInvestigations,
  type DesignDraft,
  decodeDesign,
  designSummary,
  newDesign,
  recommendsDesign,
  reviseDesign,
  selectDesign,
  submittedChoices,
} from "./service/contracts/design.ts";
import {
  catalogOffers,
  decodeSessionId,
  nearestSelectableThinkingLevel,
  readableRoleModels,
} from "./service/contracts/models.ts";
import type { ChatTurn } from "./service/contracts/workbench.ts";
import {
  hasReviewHistory,
  isArchivedPlan,
  type ProposalInput,
  readableContinuation,
  readableDelivery,
  readableDeliveryRun,
  readableOutcomes,
  recordedInvestigations,
  researchInput,
  stepDisplayState,
  WorkflowInputError,
  type WorkflowProposal,
  type WorkflowRequest,
  type WorkflowResponse,
  type WorkflowRun,
  workflowDiagnostics,
  workflowProposalInput,
} from "./service/contracts/workflow.ts";
import { ServiceCoordination } from "./service/coordination.ts";
import { hash, PrivateFiles } from "./service/private-files.ts";
import { routeTableBrief } from "./service/project-knowledge.ts";
import { projectChecks } from "./service/workflow-derived.ts";
import {
  ContractError,
  canonicalJson,
  decodeId,
  decodeModelSelector,
  type ErrorCode,
  type ModelSelector,
  type PublicError,
  type Reply,
} from "./service-contract.ts";
import { CADENCE_MODE_ENTRY } from "./session-entries.ts";
import { diagnosticText } from "./verification-diagnostics.ts";
import {
  canonicalAmbientRoot,
  effectiveWorkspace,
  resolveWorkspace,
} from "./workspace.ts";

export { CADENCE_MODE_ENTRY };

const CONTEXT = "cadence-mode-context";
const READY = "cadence-mode-ready";
const TOOLS = [
  "cadence_design",
  "cadence_knowledge",
  "cadence_research",
  "cadence_plan",
  "cadence_start",
  "cadence_status",
  "cadence_cancel",
  "cadence_model",
];
const EXIT_HINT =
  "type `退出 Cadence` or `exit cadence`, or run `/cadence exit`";
/** Native additions to the shared conversation policy. */
const NATIVE =
  "PI TERMINAL: The user leaves Cadence mode by typing 退出 Cadence or exit cadence, or by running /cadence exit; you cannot exit for them, so tell them exactly this when they ask. Approval is the user's own typed 按计划实施 or the Start dialog. Workflow subagents appear in Pi's agent panel; cadence_status with a stepId (and transcript: true) reads one step's retained result or transcript.";
/** An Enter that closes a model-opened dialog must arrive after it settled. */
export const DIALOG_SETTLE_MS = 250;
/** Each Pi process tells the user once per project about an owner it started. */
const announcedOwners = new Set<string>();
// /reload can reload this module, but retains Pi's --no-session manager.
// Keep only position hashes on that manager, never a process-wide evidence pool.
const MEMORY_CHECKPOINTS = Symbol.for(
  "@abelxiaoxing/cadence/design-checkpoints",
);
const LIVE_FILE = Symbol.for("@abelxiaoxing/cadence/design-file-pin");
type CheckpointManager = ExtensionContext["sessionManager"] & {
  [MEMORY_CHECKPOINTS]?: Map<string, string>;
  [LIVE_FILE]?: SessionFileProof | null;
};

export interface CadenceModeState {
  design?: DesignDraft;
  enabled: boolean;
  cwd: string;
  runId: string | null;
  proposal: WorkflowProposal | null;
  previousTools: string[];
}
const idle = (): CadenceModeState => ({
  enabled: false,
  cwd: "",
  runId: null,
  proposal: null,
  previousTools: [],
});
/** Session restoration restores mode/context, NEVER a grant, pending command or action replay. */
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
        // Pi retains the original entry. An unreadable draft carries no plan authority.
      }
    }
    state = {
      ...(design ? { design } : {}),
      enabled: v.enabled,
      cwd,
      runId: v.runId,
      proposal: null,
      previousTools: v.previousTools.filter((n) => !TOOLS.includes(n)),
    };
  }
  return state;
}
/** Raw terminal evidence is ephemeral, never supplied by model/tool text or
 * paste. Pi trims what it submits, so comparisons use the trimmed text. */
export class CadenceUserInput {
  private value: { text: string; at: number } | undefined;
  private pasting = false;
  private dialog: { opened: number; fresh: boolean } | undefined;
  clear() {
    this.value = undefined;
  }
  input(data: string, text: string, eligible: boolean, at = Date.now()) {
    this.clear();
    if (data.includes("\x1b[200~")) this.pasting = true;
    if (data.includes("\x1b[201~")) {
      this.pasting = false;
      return;
    }
    if (this.pasting || !matchesKey(data, Key.enter)) return;
    if (this.dialog) {
      // Only a typed Enter after the dialog settled may confirm it; a
      // type-ahead Enter meant for the editor never does.
      if (at - this.dialog.opened >= DIALOG_SETTLE_MS) this.dialog.fresh = true;
      return;
    }
    if (eligible) this.value = { text, at };
  }
  completeCommand(before: string, after: string) {
    if (this.value?.text === before) this.value.text = after;
  }
  openDialog(at = Date.now()) {
    this.clear();
    this.dialog = { opened: at, fresh: false };
  }
  /** True only when a fresh typed Enter was seen while the dialog was open. */
  closeDialog(): boolean {
    const fresh = this.dialog?.fresh === true;
    this.dialog = undefined;
    return fresh;
  }
  consumeCommand(args: string, at = Date.now()) {
    const typed = this.value?.text.trim();
    if (
      !typed ||
      !/^\/cadence(?:[ \t]+[^\r\n]*)?$/u.test(typed) ||
      typed.replace(/^\/cadence[ \t]*/u, "") !== args.trim()
    ) {
      this.clear();
      return false;
    }
    return this.consume(typed, at);
  }
  consume(text: string, at = Date.now()) {
    const v = this.value;
    this.clear();
    return (
      !!v && v.text.trim() === text.trim() && at >= v.at && at - v.at < 1500
    );
  }
}
const approved = (s: string) =>
  /^(?:按(?:这个|本)?计划(?:开始)?(?:执行|实施)|确认(?:计划并)?(?:执行|实施)|approve and execute)[。.!！]?$/iu.test(
    s.trim(),
  );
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
/** Codes after which the attachment itself may be dead or superseded. A
 * restarted owner on the same port answers the old capability with
 * `forbidden`/`unauthenticated`; the registry check decides whether to drop it. */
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
/** The exact plan text, shown in full whether or not tool output is expanded.
 * Markdown needs Pi's initialized theme; plain text is the fallback. */
function planComponent(text: string): Component {
  const clean = diagnosticText(text, Number.MAX_SAFE_INTEGER);
  const plain = new Text(clean, 0, 0);
  let markdown: Markdown | undefined;
  try {
    markdown = new Markdown(clean, 0, 0, getMarkdownTheme());
  } catch {
    markdown = undefined;
  }
  return {
    render(width) {
      try {
        if (markdown) return markdown.render(width);
      } catch {
        markdown = undefined;
      }
      return plain.render(width);
    },
    invalidate() {
      markdown?.invalidate();
      plain.invalidate();
    },
  };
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
  // A Pi send can contain many model turns. Only a delivered input starts a
  // new collection; neither a retained run nor a status read contributes.
  type Send = {
    delivery:
      | "awaiting-create"
      | "awaiting-append"
      | "bound"
      | "unbound"
      | ((fd: number) => boolean); // Existing file: verify the entry Pi appended.
    investigations: Set<string>;
    confirmed?: DesignDraft;
    matchesSubmission?: () => boolean;
    published?: DesignDraft;
  };
  let send: Send | undefined;
  let guardCalls = new CoordinatorGuard();
  let lastObserved: WorkflowRun | undefined;
  // Bound on session_start, or when Pi first materializes a new session.
  // Never resolve the outgoing manager's former path to save a bookmark.
  let sessionSource: ReturnType<typeof nativeFileSource>;
  const bindFile = (manager: CheckpointManager) => {
    // /reload retains even a manager whose first append wasn't witnessed.
    if (!(LIVE_FILE in manager))
      manager[LIVE_FILE] = nativeFileSource(manager.getSessionFile?.(), true);
    sessionSource = manager[LIVE_FILE];
  };
  const releaseFile = (manager: CheckpointManager) => {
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
    // An idle custom-message run has no user prompt. On existing files Pi
    // writes its trigger too; a new file flushes it with the first assistant.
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
    const manager: CheckpointManager = ctx.sessionManager;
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
    // Before Pi's exclusive first create, only an absent path is expected.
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
  });
  const boundSend = (ctx: ExtensionContext) => {
    const origin = send;
    if (!origin) return;
    const delivery = origin.delivery;
    // Only the original file can confirm or disprove this append. Leave
    // the check pending if a context or tool observes a gap or a copy.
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
  // before_agent_start identifies the first user prompt. Its confirmation is
  // installed only when Pi actually delivers that first message.
  let firstConfirmation: { design: DesignDraft; text: string } | undefined;
  let submittedInput:
    | { design: DesignDraft; text: string; dispatch?: object }
    | undefined;
  // sendUserMessage has no caller ID on its input event. Preserve the actual
  // /cadence design dispatch across Pi's awaits, not a guess from its text.
  const designDispatch = new AsyncLocalStorage<{ design?: DesignDraft }>();
  const forgetSend = () => {
    cancelWitness?.();
    cancelWitness = undefined;
    send = undefined;
    startingMessage = undefined;
    submittedInput = undefined;
    firstConfirmation = undefined;
  };
  // One native conversation has one current run/proposal. Claim synchronously,
  // before any attachment/model await; status and explicit Cancel remain usable.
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
      return await body(claim);
    } finally {
      if (mutation === claim) mutation = undefined;
    }
  };
  const changingSend = <T>(
    ctx: ExtensionContext,
    body: (claim: Mutation) => Promise<T>,
  ) => changing(ctx, body, true);
  let permission: { id: string; digest: string; at: number } | undefined;
  let allowStart = false,
    reattach = false;
  let attaching: Promise<void> | undefined,
    selecting: Promise<void> | undefined;
  let unsubscribe: (() => void) | undefined,
    poll: ReturnType<typeof setInterval> | undefined;
  let polling = false,
    warnedPreferences = false;
  /** Tools to restore while this session shows only Cadence tools. */
  let applied: string[] | undefined;
  /** A run whose unknown outcome the user explicitly observed. */
  let acknowledgedUnknown: string | undefined;
  /** Workflow results that finished while Pi was busy, appended once idle. */
  let pending: { generation: number; content: string }[] = [];
  const raw = new CadenceUserInput(),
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
  // Proposal bodies stay in tool results; the entry restores mode only.
  const persist = () =>
    pi.appendEntry(CADENCE_MODE_ENTRY, { ...state, proposal: null });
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
  const hide = () => {
    const current = pi.getActiveTools();
    if (current.some((n) => TOOLS.includes(n)))
      pi.setActiveTools(current.filter((n) => !TOOLS.includes(n)));
  };
  const release = () => {
    if (!applied) return;
    const previous = applied;
    applied = undefined;
    pi.setActiveTools(previous);
  };
  const engage = () => {
    if (!applied) {
      const current = pi.getActiveTools().filter((n) => !TOOLS.includes(n));
      applied = state.previousTools.length ? state.previousTools : current;
    }
    pi.setActiveTools(TOOLS);
  };
  const stopPolling = () => {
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
  const summarize = (run: WorkflowRun) =>
    `Cadence ${run.status} • ${run.goal}\nRun: ${run.id} · route revision ${run.revision ?? 0} · stepsBefore ${run.stepsBefore ?? 0}\n${workflowDiagnostics(run)}\n${readableDeliveryRun(run)}\n${run.steps.map((s) => `${s.kind} ${s.id}${s.investigation ? ` · investigation ${s.investigation}` : ""}: ${stepDisplayState(s)}${s.exitCode === null ? "" : ` (exit ${s.exitCode})`}\n${s.text}${s.truncated ? "\n[Preview truncated; full result retained by owner.]" : ""}`).join("\n")}\n${run.notice}${run.mergedCommit ? `\nLocal merge: ${run.mergedCommit}` : ""}${run.status === "unknown" ? "\nOutcome unknown: neither completed nor failed. Its actual effects are not inferred, and the owner keeps any fences." : ""}\n${!hasReviewHistory(run) ? "" : "Automatic review is not human review. "}Cadence mode remains enabled.`;
  const agentDir = () => getAgentDir();
  /** The project's route table for this turn's system prompt. A turn never
   * fails because the table, or the workspace it is in, cannot be read. */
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
    // service-cli needs Node; a compiled or Bun-run Pi has no Node execPath.
    const bun = !!process.versions.bun;
    const cli = fileURLToPath(new URL("./service-cli.mjs", import.meta.url));
    if (!existsSync(cli))
      throw new Error(
        `Cadence build output is missing (${cli}). If running from a local checkout, build it first with: bun run build`,
      );
    // Explicit mode entry/current user Send only. No install or boot registration.
    const launched = await pi.exec(
      bun ? "node" : process.execPath,
      [cli, "project", "open", ctx.cwd, "--agent-dir", agentDir()],
      { timeout: 20000 },
    );
    // A signal (including the timeout) reports code 0 from Pi's exec.
    if (launched.killed || launched.code !== 0)
      throw new Error(
        `Cadence project owner could not start${launched.killed ? " before its startup deadline" : ""}.${bun ? " Pi runs on Bun here; on-demand startup needs Node.js 22.19+ on PATH." : ""}${launched.stderr.trim() ? `\n${launched.stderr.trim().split("\n").slice(-3).join("\n")}` : ""}\nDetails: cadence doctor --workspace ${JSON.stringify(ctx.cwd)}`,
      );
    let workspace = effectiveWorkspace(ctx.cwd).workspace;
    try {
      const report = JSON.parse(
        launched.stdout.trim().split("\n").at(-1) ?? "",
      );
      if (typeof report?.workspace === "string") workspace = report.workspace;
    } catch {
      // The command succeeded; only the optional path detail is missing.
    }
    if (!announcedOwners.has(workspace)) {
      announcedOwners.add(workspace);
      ctx.ui.notify(
        `Cadence started a background project owner for ${workspace}. It keeps running after Pi exits so accepted work can finish; it is not a boot service. Stop it explicitly with: ${projectStopCommand(workspace)}`,
        "info",
      );
    }
  };
  /** Attach once; a dead, superseded or half-made attachment is replaced on
   * the next call. A live owner and its configuration are never replaced. */
  const ensureAttached = (ctx: ExtensionContext) => {
    if (attaching) return attaching;
    const expected = generation;
    const check = () => {
      active(ctx);
      if (generation !== expected) throw new ContractError("stale");
    };
    const operation = (async () => {
      const broken = !!connection.client && (reattach || !connection.session);
      if (connection.client && !broken) return;
      reattach = false;
      if (broken) connection.forgetSuperseded(ctx.cwd);
      const observed = new ServiceCoordination(
        effectiveWorkspace(ctx.cwd).workspace,
      ).inspect();
      const notRunning =
        observed.status === "absent" || observed.status === "stopped";
      if (notRunning && allowStart) {
        await launchOwner(ctx);
        check();
      }
      try {
        await connection.attach(ctx.cwd);
      } catch (error) {
        if (notRunning || !allowStart) {
          reattach = true;
          throw error;
        }
        // A registration left by an owner that died (machine restart, crash)
        // does not answer; opening the project recovers it automatically.
        await launchOwner(ctx);
        check();
        connection.forgetSuperseded(ctx.cwd);
        try {
          await connection.attach(ctx.cwd);
        } catch (again) {
          reattach = true;
          throw again;
        }
      }
      check();
    })();
    attaching = operation;
    return operation.finally(() => {
      if (attaching === operation) attaching = undefined;
    });
  };
  /** The remembered (or current Pi) model on the owner, shared in flight, so
   * a model-selecting caller never inherits an attach-only connection. */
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
      const preferences = new CadencePreferences(agentDir());
      let saved: ModelSelector | null = null,
        unreadable = false;
      try {
        saved = observed.context.model ?? preferences.read();
      } catch {
        unreadable = true;
        if (!warnedPreferences) {
          warnedPreferences = true;
          ctx.ui.notify(
            `Cadence model preference ${preferences.path} is unreadable; using the current Pi model. Ask Cadence to change its model to rewrite that file.`,
            "warning",
          );
        }
      }
      let selected: ModelSelector | null = null;
      if (saved) {
        if (catalogOffers(catalog.entries, saved)) {
          selected = saved;
        } else {
          // The model may remain while its thinking options narrow: align to
          // the nearest selectable level instead of failing the restore.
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
      if (!saved && !unreadable)
        try {
          preferences.save(selected);
        } catch {
          // Remembering is optional; the owner already uses this model.
        }
    })();
    selecting = operation;
    return operation.finally(() => {
      if (selecting === operation) selecting = undefined;
    });
  };
  const connect = async (ctx: ExtensionContext, selectModel = true) => {
    const expected = generation;
    active(ctx);
    await ensureAttached(ctx);
    if (generation !== expected) throw new ContractError("stale");
    if (!connection.client) throw new ContractError("unavailable");
    if (selectModel) await ensureModel(ctx);
    if (generation !== expected) throw new ContractError("stale");
  };
  const request = async (
    ctx: ExtensionContext,
    input: WorkflowRequest,
    commandId = randomUUID(),
    sending?: () => void,
    claim?: Mutation,
  ): Promise<WorkflowResponse> => {
    claim?.assertCurrent();
    const expected = generation;
    await connect(
      ctx,
      input.action === "research" || input.action === "propose",
    );
    if (!connection.client || !connection.session)
      throw new ContractError("unavailable");
    const command = {
      kind: "workflow" as const,
      commandId,
      epoch: connection.session.epoch,
      request: input,
    };
    if (expected !== generation) throw new ContractError("stale");
    claim?.assertCurrent();
    active(ctx);
    // Everything before this point had no owner effect.
    sending?.();
    const reply = await connection.client.workbenchCommand(command);
    // Only a definite, explained rejection of the proposal can be corrected.
    // In particular, leave research refusal effects intact for run tracking.
    if (
      input.action === "propose" &&
      generation === expected &&
      reply.kind === "error" &&
      reply.error.effect === "none" &&
      reply.error.code === "invalid" &&
      reply.error.detail
    ) {
      claim?.assertCurrent();
      return guardCalls.reject("cadence_plan", input.plan, reply.error.detail);
    }
    const r = value(reply);
    if (generation !== expected) throw new ContractError("stale");
    claim?.assertCurrent();
    if (r.kind !== "workflow") throw new ContractError("invalid");
    const response = r.response;
    if (
      ((input.action === "execute" || input.action === "research") &&
        (response.type !== "run" || response.run.id !== commandId)) ||
      (input.action === "cancel" &&
        (response.type !== "run" || response.run.id !== input.runId)) ||
      // The owner may redact credential-like text; its proposal is the exact
      // plan that would run and is what the user sees and approves.
      (input.action === "propose" &&
        (response.type !== "proposal" || response.proposal.id !== commandId)) ||
      (input.action === "prepare" &&
        (response.type !== "grant" ||
          response.proposal.id !== input.proposalId ||
          response.proposal.digest !== input.digest))
    )
      throw new ContractError("unavailable");
    return response;
  };
  /** A run, or proof that the owner never accepted it: a reachable owner that
   * has no record of the ID and does not list it as active. */
  const observe = async (
    ctx: ExtensionContext,
    id: string,
  ): Promise<{ run: WorkflowRun } | { absent: true }> => {
    await connect(ctx, false);
    const reply = await client().workbenchRead({ kind: "workflow", id });
    if (reply.kind === "error" && reply.error.code === "unavailable") {
      const roster = await client().workbenchRead({ kind: "workflow-active" });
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
    if (id === state.runId && engaged(ctx)) lastObserved = r.response.run;
    return { run: r.response.run };
  };
  const forget = (id: string) => {
    if (state.runId !== id) return "";
    state.runId = null;
    persist();
    return `Attempted run ${id} is not known to the owner and is not active, so it was never accepted. Cadence forgot it; nothing was replayed.\n`;
  };
  /** Returns a notice when an attempted run was proven absent and forgotten. */
  const requireSettledRun = async (ctx: ExtensionContext, claim: Mutation) => {
    claim.assertCurrent();
    const id = state.runId;
    if (!id) return "";
    const seen = await observe(ctx, id);
    claim.assertCurrent();
    if ("absent" in seen) return forget(id);
    const previous = seen.run;
    if (["running", "queued"].includes(previous.status))
      throw new Error(
        "The current workflow is still active. Keep discussing or use cadence_status/cadence_cancel; do not replace its identity with another goal.",
      );
    if (previous.status === "unknown" && acknowledgedUnknown !== previous.id)
      throw new Error(
        `Workflow ${previous.id} has an unknown outcome (for example, its owner stopped while it ran); it is neither completed nor failed. Call cadence_status to observe it explicitly; after that research or a new plan may continue.`,
      );
    return "";
  };
  const deliver = (ctx: ExtensionContext, run: WorkflowRun) => {
    ctx.ui.notify(
      `Cadence workflow ${run.status}: ${run.goal.slice(0, 160)}`,
      run.status === "completed" ? "info" : "warning",
    );
    // A message appended mid-turn would split a tool call from its result.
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
    const expected = generation;
    poll = setInterval(() => {
      if (polling || generation !== expected || !state.enabled) return;
      polling = true;
      void observe(ctx, id)
        .then((seen) => {
          if (generation !== expected || state.runId !== id) return;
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
            deliver(ctx, run);
          }
        })
        .catch(() => {
          stopPolling();
          status("observation unavailable; work may continue");
        })
        .finally(() => {
          polling = false;
        });
    }, 2000);
    poll.unref?.();
  };
  let consentEpoch = 0;
  /** A model-opened selection counts only with a typed, non-paste Enter
   * after the dialog settled; anything else reads as no selection. */
  const pick = async (
    ctx: ExtensionContext,
    title: string,
    options: string[],
  ) => {
    const expected = consentEpoch;
    raw.openDialog();
    let choice: string | undefined;
    try {
      choice = await ctx.ui.select(title, options);
    } finally {
      if (expected === consentEpoch && !raw.closeDialog()) choice = undefined;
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
    raw.clear();
    raw.closeDialog();
    permission = undefined;
    allowStart = false;
  };
  const leave = async () => {
    ++generation;
    forgetSend();
    revokeConsent();
    pending = [];
    stopPolling();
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
    state = { ...state, enabled: false, proposal: null };
    if (state.design) state.design = clearDesignInvestigations(state.design);
    persist();
    status();
    void leave().catch(() => {});
    ctx.ui.notify(
      "Cadence mode disabled. Accepted work, if any, continues; exit is not Cancel.",
      "info",
    );
  };
  // The Send that showed this draft identifies its original reply. Later chat
  // can advance the departure position without moving that reply.
  let designReply: string | undefined;
  const designPosition = (
    ctx: ExtensionContext,
    design: DesignDraft,
    leaf: string,
  ) => {
    const manager = ctx.sessionManager;
    const key = hash(
      JSON.stringify([sessionSource?.key, manager.getSessionId(), design.id]),
    );
    // Display names and labels annotate a position. Follow their actual
    // parents, never a label's target (which may be on another branch).
    let entry = manager.getEntry(leaf);
    while (
      (entry?.type === "session_info" || entry?.type === "label") &&
      entry.parentId
    )
      entry = manager.getEntry(entry.parentId);
    if (!entry) return;
    return {
      key,
      at: hash(
        JSON.stringify([
          key,
          ctx.cwd,
          entry.id,
          design.revision,
          design.investigations,
        ]),
      ),
    };
  };
  const rememberDesignReply = (ctx: ExtensionContext, replyEntry?: string) => {
    const published = send?.published;
    if (
      !published ||
      state.design !== published ||
      (!replyEntry && designReply) ||
      !onSessionFile(ctx)
    )
      return;
    const leaf = replyEntry ?? ctx.sessionManager.getLeafId();
    if (leaf) designReply = designPosition(ctx, published, leaf)?.at;
  };
  // Pi reopens the last entry appended to a session file, not the last entry
  // this terminal saw. Never append on departure. The bookmark holds only
  // position hashes; taking it at either position takes the whole handoff.
  const designCheckpoint = (
    ctx: ExtensionContext,
    operation: "save" | "take",
    reason?: string,
    outgoingLeaf?: string,
  ) => {
    const design = state.design;
    if (!engaged(ctx) || !design) return false;
    const manager: CheckpointManager = ctx.sessionManager;
    const file = manager.getSessionFile();
    const memoryOnly = !file || !!sessionSource?.release;
    if (memoryOnly && reason !== "tree" && reason !== "reload") return false;
    const leaf = outgoingLeaf ?? manager.getLeafId();
    if (!design.investigations || !leaf || (file && !sessionSource))
      return false;
    if (file && operation === "take" && !onSessionFile(ctx)) return false;
    try {
      const position = designPosition(ctx, design, leaf);
      if (!position) return false;
      const { key, at } = position;
      const positions = designReply ? `${at}\n${designReply}` : at;
      const matches = (saved?: string) => {
        const [departure, reply] = saved?.split("\n") ?? [];
        if (at !== departure && at !== reply) return false;
        designReply = reply;
        return true;
      };
      if (memoryOnly) {
        manager[MEMORY_CHECKPOINTS] ??= new Map();
        const memory = manager[MEMORY_CHECKPOINTS];
        if (operation === "save") memory.set(key, positions);
        else if (matches(memory.get(key))) return memory.delete(key);
        return false;
      }
      const files = new PrivateFiles(
        canonicalAmbientRoot(getAgentDir()),
        false,
      );
      const bookmark = join(
        files.namespace,
        "cadence",
        "design-checkpoints",
        key,
      );
      const saved = files.read(bookmark);
      if (operation === "save") {
        if (!saved) files.create(bookmark, positions);
        else if (saved.bytes.toString() !== positions)
          files.replace(bookmark, saved, positions);
      } else if (saved && matches(saved.bytes.toString())) {
        files.remove(bookmark, saved);
        return true;
      }
    } catch {
      // An unavailable local position cannot authorize inheritance or stop Pi.
    }
    return false;
  };
  const rebind = (
    ctx: ExtensionContext,
    reason?: SessionStartEvent["reason"] | "tree",
  ) => {
    context = ctx;
    const manager = ctx.sessionManager;
    designReply = undefined;
    state = restoreCadenceMode(manager.getBranch(), ctx.cwd);
    if (state.design?.investigations) {
      if (
        !(
          reason === "startup" ||
          reason === "resume" ||
          reason === "reload" ||
          reason === "tree"
        ) ||
        !designCheckpoint(ctx, "take", reason)
      )
        state.design = clearDesignInvestigations(state.design);
    }
    acknowledgedUnknown = undefined;
    if (engaged(ctx)) engage();
    else {
      // Only a session that showed Cadence tools changes the active set.
      release();
      hide();
    }
  };
  pi.on("session_start", (event, ctx) => {
    void leave().catch(() => {});
    unsubscribe?.();
    unsubscribe = undefined;
    const manager: CheckpointManager = ctx.sessionManager;
    if (event.reason !== "reload" || !guard(ctx)) {
      releaseFile(manager);
      delete manager[MEMORY_CHECKPOINTS];
    }
    sessionSource = undefined;
    if (guard(ctx)) bindFile(manager);
    rebind(ctx, event.reason);
    if (state.enabled && !engaged(ctx) && ctx.hasUI)
      ctx.ui.notify(
        `Cadence mode is saved for this conversation but inactive here: it needs a trusted interactive Pi terminal. Ordinary tools remain available; to leave the mode, ${EXIT_HINT}.`,
        "info",
      );
    status(state.runId ? "retained work; ask for status" : "ready");
    if (ctx.mode === "tui")
      unsubscribe = commandTerminalInput(
        ctx,
        "cadence",
        (data) =>
          raw.input(
            data,
            ctx.ui.getEditorText(),
            guard(ctx) && ctx.isIdle() && !ctx.hasPendingMessages(),
          ),
        (before, after) => raw.completeCommand(before, after),
      );
  });
  pi.on("session_shutdown", async (event, ctx) => {
    try {
      designCheckpoint(ctx, "save", event.reason);
    } finally {
      if (event.reason !== "reload") releaseFile(ctx.sessionManager);
      unsubscribe?.();
      unsubscribe = undefined;
      release();
      await departure(leave());
    }
  });
  // Opening a picker may invalidate terminal consent, but doesn't change the
  // running agent, its connection, or the message it is answering.
  pi.on("session_before_switch", revokeConsent);
  pi.on("session_before_fork", revokeConsent);
  pi.on("session_before_tree", revokeConsent);
  pi.on("session_tree", (event, ctx) => {
    // Pi has already moved its leaf, but the outgoing state still owns its
    // draft. Park that exact position before restoring the selected branch.
    const navigated = event.newLeafId === ctx.sessionManager.getLeafId();
    if (navigated && event.oldLeafId)
      designCheckpoint(ctx, "save", "tree", event.oldLeafId);
    void leave().catch(() => {});
    rebind(ctx, navigated ? "tree" : undefined);
    status();
  });
  // Pi supplies the persisted entries before any after-turn annotations. If
  // the Send ends without a turn boundary, use its last observed position.
  const resetGuard = (ctx: ExtensionContext) => {
    if (guardCalls.stopped && engaged(ctx)) engage();
    guardCalls = new CoordinatorGuard();
  };
  pi.on("turn_end", (event, ctx) => {
    // Native extensions cannot wrap the owning agent. After the completed batch
    // withhold the tools for the final response, including pre-hook SDK errors.
    if (
      engaged(ctx) &&
      !guardCalls.stopped &&
      event?.toolResults &&
      guardCalls.finish(event.toolResults)
    ) {
      hide();
      ctx.ui.notify(loopNotice(guardCalls.lastError), "warning");
    }
    if (send?.published)
      rememberDesignReply(
        ctx,
        event.toolResultEntryIds.at(-1) ?? event.messageEntryId,
      );
  });
  pi.on("agent_settled", (_event, ctx) => {
    resetGuard(ctx);
    rememberDesignReply(ctx);
    forgetSend();
    flush(ctx);
  });
  const submitDesign = (ctx: ExtensionContext, draft: DesignDraft) => {
    const design = reviseDesign(draft, draft.answers, true);
    // Submitting choices is allowed on a copy. It cannot mint a confirmation
    // for the original's research, even if that file returns before delivery.
    const confirmed = onSessionFile(ctx) ? design : undefined;
    state.design = design;
    state.proposal = null;
    permission = undefined;
    persist();
    return { design, confirmed };
  };
  pi.on("input", (event, ctx) => {
    if (!state.enabled) return;
    context = ctx;
    // Exit is never consent and never cancels work: honored from the user's
    // terminal or RPC client even while Pi is busy, never from an extension.
    if (event.source !== "extension" && exiting(event.text)) {
      exit(ctx);
      return { action: "handled" as const };
    }
    if (!engaged(ctx)) return;
    permission = undefined;
    // A queue notification is neither the initial prompt nor a submission.
    // It can even arrive while Pi is preparing that prompt.
    if (event.streamingBehavior) {
      raw.clear();
      return;
    }
    submittedInput = undefined;
    const human = event.source === "interactive" && raw.consume(event.text);
    const dispatch = designDispatch.getStore();
    if (human) allowStart = true;
    if (human && state.design && recommendsDesign(event.text)) {
      const { confirmed } = submitDesign(ctx, state.design);
      if (confirmed) submittedInput = { design: confirmed, text: event.text };
    } else if (
      event.source === "extension" &&
      state.design?.submitted &&
      dispatch?.design === state.design &&
      event.text === designSummary(state.design)
    ) {
      delete dispatch.design;
      if (onSessionFile(ctx))
        submittedInput = { design: state.design, text: event.text, dispatch };
    }
    if (
      human &&
      approved(event.text) &&
      state.proposal &&
      !isArchivedPlan(state.proposal.plan)
    )
      permission = {
        id: state.proposal.id,
        digest: state.proposal.digest,
        at: Date.now(),
      };
    return undefined;
  });
  // The shared policy and static route table live in the per-turn system prompt
  // for prefix-cache reuse; one bounded working-memory message per turn is kept
  // and older copies are filtered from the context.
  pi.on("before_agent_start", (event, ctx) => {
    if (!engaged(ctx)) return;
    const input = submittedInput;
    submittedInput = undefined;
    firstConfirmation =
      event.messageType === "user" &&
      input &&
      input.text === event.prompt &&
      (!input.dispatch || input.dispatch === designDispatch.getStore()) &&
      input.design === state.design &&
      onSessionFile(ctx)
        ? input
        : undefined;
    return {
      systemPrompt: `${event.systemPrompt}\n\n${INSTRUCTIONS}\n${NATIVE}${routeTable(ctx)}`,
      message: {
        customType: CONTEXT,
        content: buildCoordinatorContext({
          runs: state.runId ? [state.runId] : [],
          recent:
            lastObserved && lastObserved.id === state.runId
              ? [lastObserved]
              : [],
          proposal: state.proposal,
          design: state.design,
          surface: "native",
        }),
        display: false,
      },
    };
  });
  // Idle custom-message runs have no user message_start. Prompt preparation
  // (including that for an ordinary send) never displaces a delivered message.
  pi.on("agent_start", (_event, ctx) => {
    if (engaged(ctx)) send ??= beginSend(ctx);
  });
  // Steers/follow-ups arrive inside the running agent loop, without a new
  // before_agent_start. Claim their scope only when Pi delivers the message.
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
    rememberDesignReply(ctx);
    resetGuard(ctx);
    send = beginSend(ctx);
    const expected = firstConfirmation?.text;
    if (
      firstConfirmation &&
      expected === deliveredText() &&
      send.delivery !== "unbound"
    ) {
      send.confirmed = firstConfirmation.design;
      // An extension can replace the prompt before Pi persists it. Only the
      // actual submission can spend the card; a shallow copy changes nothing.
      send.matchesSubmission = () => expected === deliveredText();
    }
    firstConfirmation = undefined;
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
      : engaged(ctx) && !TOOLS.includes(event.toolName)
        ? {
            block: true,
            reason: `Cadence uses coordinated readonly investigation and approved service execution. Use cadence_research/plan/status; to use ordinary host tools the user must leave Cadence (${EXIT_HINT}).`,
          }
        : undefined,
  );
  const publishPlan = async (
    ctx: ExtensionContext,
    claim: Mutation,
    plan: ProposalInput,
    design: DesignDraft | undefined,
    confirmed: DesignDraft | undefined,
    requiresFile: boolean,
    signal?: AbortSignal,
  ) => {
    const check = () => {
      claim.assertCurrent();
      if (
        signal?.aborted ||
        state.design !== design ||
        (requiresFile && !onSessionFile(ctx))
      )
        throw new ContractError("stale");
    };
    await connect(ctx);
    check();
    permission = undefined;
    const notice = await requireSettledRun(ctx, claim);
    const response = await request(
      ctx,
      {
        action: "propose",
        plan,
        model: value(await client().models(undefined, conversation(ctx)))
          .version,
      },
      undefined,
      check,
      claim,
    );
    check();
    if (response.type !== "proposal") throw new ContractError("invalid");
    state.proposal = response.proposal;
    if (confirmed && state.design === confirmed) {
      state.design = clearDesignInvestigations(confirmed);
      if (send) send.confirmed = undefined;
    }
    persist();
    status("awaiting plan approval");
    return { notice, response };
  };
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
        "Prepare result and execution scope (use recommendations for unanswered questions)";
      const selected = await ctx.ui.select("Design choices", [
        ...labels,
        submit,
        "Use all recommendations",
      ]);
      valid();
      if (!selected) return;
      if (selected === "Use all recommendations") {
        state.design = reviseDesign(
          d,
          selectDesign(d.questions, [], true),
          false,
        );
        state.proposal = null;
        permission = undefined;
        persist();
        continue;
      }
      if (selected === submit) return submitDesign(ctx, d);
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
      state.design = decodeDesign(
        reviseDesign(
          d,
          [...d.answers.filter((old) => old.question !== q.id), a],
          false,
        ),
      );
      state.proposal = null;
      permission = undefined;
      persist();
    }
  };
  pi.registerCommand("cadence", {
    description:
      "Enable Cadence for this conversation: /cadence [goal]. It stays on until you type 退出 Cadence / exit cadence or run /cadence exit.",
    handler: async (args, ctx) => {
      if (EXIT_ARGS.has(args.trim().toLowerCase())) {
        exit(ctx);
        return;
      }
      if (!guard(ctx) || !ctx.isIdle() || ctx.hasPendingMessages()) {
        raw.clear();
        if (ctx.hasUI)
          ctx.ui.notify(
            guard(ctx)
              ? "Cadence: wait until Pi is idle, then enter /cadence again."
              : "Cadence mode needs a trusted interactive Pi terminal.",
            "info",
          );
        return;
      }
      if (!raw.consumeCommand(args)) return;
      context = ctx;
      permission = undefined;
      allowStart = true;
      if (state.enabled) reattach = true;
      else {
        state = {
          ...idle(),
          enabled: true,
          cwd: ctx.cwd,
          runId: state.runId,
          design: state.design,
          previousTools: pi.getActiveTools().filter((n) => !TOOLS.includes(n)),
        };
        persist();
      }
      engage();
      status();
      if (args.trim() === "design" && state.design) {
        await changingSend(ctx, async (claim) => {
          const submission = await editDesign(ctx, claim.assertCurrent);
          if (!submission) return;
          claim.assertCurrent();
          designDispatch.run({ design: submission.confirmed }, () =>
            pi.sendUserMessage(designSummary(submission.design), {
              expandPromptTemplates: false,
            }),
          );
        });
        return;
      }
      pi.sendMessage(
        {
          customType: "cadence-mode",
          content: `Cadence mode is ON for this conversation until you explicitly leave it (${EXIT_HINT}). I will investigate and clarify first; implementation requires approval of the final plan. No task-manager menu or repeated /cadence is needed.`,
          display: true,
        },
        { triggerTurn: false },
      );
      if (args.trim())
        pi.sendUserMessage(args.trim(), { expandPromptTemplates: false });
      // This turn starts without a prompt, so it carries the policy itself.
      else
        pi.sendMessage(
          {
            customType: READY,
            content: `${INSTRUCTIONS}\n${NATIVE}\nCadence mode is enabled. Continue the current goal if clear; otherwise ask what the user wants to accomplish. Do not create or execute a plan merely because mode was enabled.`,
            display: false,
          },
          { triggerTurn: true },
        );
    },
  });
  pi.registerTool({
    name: "cadence_knowledge",
    constrainedSampling: PREFER_STRICT,
    label: "Read project knowledge",
    description:
      "Read current checkout preparation facts, a project heading, a literal in a named source file, or a retained investigation without a research worker.",
    parameters: KNOWLEDGE_PARAMETERS,
    prepareArguments: (raw) =>
      guardCalls.prepare("cadence_knowledge", raw, knowledgeToolInput),
    async execute(_id, input, _signal, _update, ctx) {
      active(ctx);
      const source = knowledgeToolInput(input);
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
    constrainedSampling: PREFER_STRICT,
    label: "Design choices",
    description:
      "Show one editable batch of material product decisions, option costs, recommendations and acceptance. Wait for the user's batch submission.",
    parameters: DESIGN_PARAMETERS,
    async execute(_id, input, signal, _update, ctx) {
      return changingSend(ctx, async (claim) => {
        active(ctx);
        const check = () => {
          claim.assertCurrent();
          if (signal?.aborted) throw new ContractError("stale");
        };
        check();
        state.design = coordinatorInput("cadence_design", input, () =>
          newDesign(randomUUID(), input, state.design, Date.now(), [
            ...(boundSend(ctx)?.investigations ?? []),
          ]),
        );
        designReply = undefined;
        state.proposal = null;
        permission = undefined;
        persist();
        const submitted = await editDesign(ctx, check);
        check();
        if (send) {
          send.published = state.design?.investigations
            ? state.design
            : undefined;
          send.confirmed = submitted?.confirmed;
        }
        return result(
          submitted && state.design
            ? "User submitted the design. Publish the final plan.\n" +
                designSummary(state.design)
            : "Draft saved. The user can resume with /cadence design. End this turn.",
        );
      });
    },
  });
  pi.registerTool({
    name: "cadence_research",
    constrainedSampling: PREFER_STRICT,
    label: "Investigate project",
    description:
      "Delegate focused, independent readonly investigations, as many as the goal needs; the service asks all of them at once. Each answer is recorded under its investigation identity. Cite project evidence and consolidate questions in the main conversation. No code editing or task UI.",
    parameters: RESEARCH_PARAMETERS,
    async execute(_id, input, signal, update, ctx) {
      // Refused by field name before anything is asked of the service.
      const asked = coordinatorInput("cadence_research", input, () =>
        researchInput(input),
      );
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
              // Retain the attempted identity before transport: a lost reply is
              // observed, never replaced with another research request.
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
  pi.registerTool({
    name: "cadence_plan",
    label: "Propose implementation plan",
    description:
      "Publish a readable delivery agreement: goal, high-level technical design, explicit decisions, assumptions, acceptance, checks, optional links/setup/build/documents/areas and delivery policy. Use parallel only for independent worktrees. After approval the Engineer completes the change and the service verifies it. Does not execute.",
    parameters: PLAN_PARAMETERS,
    prepareArguments: (raw) =>
      guardCalls.prepare("cadence_plan", raw, preparePlanArguments),
    async execute(_id, input, signal, _update, ctx) {
      // Refused by field name before anything is asked of the service.
      if (state.design && !state.design.submitted)
        throw new Error(
          "Design choices are open. Wait for the user to submit /cadence design.",
        );
      const origin = boundSend(ctx);
      const confirmed =
        origin?.confirmed === state.design ? origin?.confirmed : undefined;
      const design = state.design;
      const plan = coordinatorInput("cadence_plan", input, () =>
        workflowProposalInput(input, {
          projectChecks: (extra) =>
            projectChecks(resolveWorkspace(ctx.cwd).root, extra),
          answers: design?.submitted ? submittedChoices(design) : undefined,
          design: confirmed?.investigations,
          current: [...(origin?.investigations ?? [])],
        }),
      );
      return changingSend(ctx, async (claim) => {
        const { notice, response } = await publishPlan(
          ctx,
          claim,
          plan,
          design,
          confirmed,
          !!(confirmed?.investigations || origin?.investigations.size),
          signal,
        );
        const shown = readableProposal(response.proposal);
        const requested = "goal" in plan ? plan : response.proposal.plan;
        const baseline = {
          ...requested,
          ...(response.proposal.plan.runnerInputs
            ? { runnerInputs: response.proposal.plan.runnerInputs }
            : {}),
          ...(response.proposal.plan.testFiles
            ? { testFiles: response.proposal.plan.testFiles }
            : {}),
          ...(response.proposal.plan.testFile
            ? { testFile: response.proposal.plan.testFile }
            : {}),
          ...(requested.links === undefined &&
          response.proposal.plan.links !== undefined
            ? { links: response.proposal.plan.links }
            : {}),
          ...(requested.build === undefined &&
          response.proposal.plan.build !== undefined
            ? { build: response.proposal.plan.build }
            : {}),
        };
        const redacted =
          canonicalJson(response.proposal.plan) !== canonicalJson(baseline);
        const linksLine = response.proposal.plan.links?.length
          ? `Managed links: ${response.proposal.plan.links.map((l) => l.path).join(", ")}\n`
          : "";
        const continuationLine = response.proposal.continuation
          ? `${readableContinuation(response.proposal.continuation)}\n`
          : "";
        // The plan is displayed by this tool's own result: a message sent now
        // would land between this tool call and its result.
        return {
          content: [
            {
              type: "text" as const,
              text: `${notice}${shown}\nPlan identity: ${response.proposal.digest}\n${redacted ? "The owner redacted credential-like text; the plan above is exactly what would run.\n" : ""}The user sees this complete plan. They can type 按计划实施 to approve these exact bytes; vague agreement is not execution consent. Existing unrelated working-copy changes are not imported into isolated candidates.`,
            },
          ],
          details: {
            plan: shown,
            summary: `# ${response.proposal.plan.goal}${readableOutcomes(response.proposal.plan)}\n\n${response.proposal.plan.decisions}\n\nAcceptance: ${response.proposal.plan.acceptance}\n\n${response.proposal.cwd} · ${response.proposal.display?.model ?? ""}\n${readableRoleModels(response.proposal.roleModels, response.proposal.display?.model ?? "not recorded")}\n${readableDelivery(response.proposal.delivery, response.proposal.continuation?.base)}\n${continuationLine}${response.proposal.plan.policy?.installs ? "Dependency installation: allowed.\n" : ""}${linksLine}${response.proposal.plan.runnerInputs?.length ? `Fixed runner inputs: ${JSON.stringify(response.proposal.plan.runnerInputs)}\n` : ""}${response.proposal.plan.baselineChecks.length ? `Before editing: ${response.proposal.plan.baselineChecks.map((c) => c.name).join(", ")}\n` : ""}${response.proposal.plan.testFiles || response.proposal.plan.testFile ? `Test argv: ${JSON.stringify(response.proposal.plan.testFiles ?? response.proposal.plan.testFile)}\n` : ""}Checks: ${response.proposal.plan.checks.map((c) => c.name).join(", ")}\nExpand the tool result for full plan details, setup and check commands.`,
            digest: response.proposal.digest,
            redacted,
          },
        };
      });
    },
    renderResult(output, options) {
      const d = output.details as
        | {
            plan?: unknown;
            summary?: unknown;
            digest?: unknown;
            redacted?: unknown;
          }
        | undefined;
      if (typeof d?.plan === "string" && typeof d.digest === "string")
        return planComponent(
          `${options.expanded || typeof d.summary !== "string" ? d.plan : d.summary}\nPlan identity: ${d.digest}\n${d.redacted === true ? "Credential-like text was redacted by the owner; this is exactly what would run.\n" : ""}Type 按计划实施 to approve these exact bytes, or keep discussing.`,
        );
      return new Text(
        diagnosticText(
          output.content
            .map((c) => (c.type === "text" ? c.text : ""))
            .join("\n"),
          Number.MAX_SAFE_INTEGER,
        ),
        0,
        0,
      );
    },
  });
  pi.registerTool({
    name: "cadence_start",
    label: "Deliver approved goal",
    description:
      "Start the current exact plan after fresh user approval. The service automatically implements, verifies fixed tests, recovers settled failures, adapts implementation, maintains project knowledge and delivers; client departure only detaches.",
    parameters: Type.Object({}),
    async execute(_id, _input, signal, _update, ctx) {
      return changing(ctx, async (claim) => {
        active(ctx);
        const proposal = state.proposal;
        if (proposal && isArchivedPlan(proposal.plan))
          throw new Error(
            "This retained agreement is read-only. Publish a new agreement before starting.",
          );
        if (!proposal)
          throw new Error("No current plan. Clarify and propose it first.");
        if (
          canonicalJson(proposal.model.conversation ?? null) !==
          canonicalJson(conversation(ctx))
        )
          throw new ContractError("stale");
        const expected = consentEpoch;
        const checkConsent = () => {
          claim.assertCurrent();
          if (consentEpoch !== expected || signal?.aborted)
            throw new ContractError("stale");
        };
        const fromInput =
          permission?.id === proposal.id &&
          permission.digest === proposal.digest &&
          Date.now() >= permission.at &&
          Date.now() - permission.at < 120000;
        permission = undefined;
        if (
          !fromInput &&
          !(await confirm(
            ctx,
            "Implement this plan automatically?",
            `${readableProposal(proposal)}\nNo push or deployment. Keeping the discussion changes nothing.`,
            "Keep discussing (do not start)",
            "Start this exact plan",
          ))
        )
          return result(
            "Not started. Cadence remains enabled for further discussion.",
          );
        checkConsent();
        if (state.proposal?.digest !== proposal.digest)
          throw new ContractError("stale");
        // The grant is fresh after consent, so reading the plan never expires it.
        const prepared = await request(
          ctx,
          {
            action: "prepare",
            proposalId: proposal.id,
            digest: proposal.digest,
          },
          undefined,
          checkConsent,
          claim,
        );
        if (
          prepared.type !== "grant" ||
          canonicalJson(prepared.proposal) !== canonicalJson(proposal)
        )
          throw new ContractError("stale");
        const commandId = randomUUID(),
          before = { runId: state.runId, proposal, design: state.design };
        let sent = false,
          started: WorkflowResponse;
        try {
          started = await request(
            ctx,
            {
              action: "execute",
              proposalId: proposal.id,
              digest: proposal.digest,
              grant: prepared.grant,
            },
            commandId,
            () => {
              checkConsent();
              // Retain the exact attempted identity before transport; a lost
              // reply is observed, never replaced with another Start or a
              // revived approval.
              state.runId = commandId;
              state.proposal = null;
              state.design = undefined;
              persist();
              sent = true;
            },
            claim,
          );
        } catch (error) {
          // A proven refusal had no effect: keep the plan for a fresh approval.
          if (
            generation === claim.generation &&
            (!sent || definite(error)) &&
            state.runId === commandId
          ) {
            state.runId = before.runId;
            state.proposal = before.proposal;
            state.design = before.design;
            persist();
          }
          throw error;
        }
        if (started.type !== "run") throw new ContractError("invalid");
        state.runId = started.run.id;
        state.proposal = null;
        state.design = undefined;
        persist();
        status("executing");
        watch(ctx, started.run.id);
        return result(
          `Accepted. Implementation, verification and agreed delivery now run under the persistent owner. No further routine approval is needed. ${started.run.id}\nCadence remains enabled. Closing/switching the conversation does not cancel this work.`,
        );
      });
    },
  });
  pi.registerTool({
    name: "cadence_status",
    constrainedSampling: PREFER_STRICT,
    label: "Observe workflow",
    prepareArguments: (raw) =>
      guardCalls.prepare("cadence_status", raw, nativeStatusToolInput),
    description:
      "Read the current pending proposal (proposal: true) or a retained workflow without replaying any action. Use runId + continuation: true for a continuation summary. Specify runId for earlier runs; otherwise selects the current run. With stepId read its result, or transcript: true for its transcript. If stepsBefore is nonzero, use before: stepsBefore to read earlier steps.",
    parameters: Type.Object({
      proposal: Type.Optional(Type.Boolean()),
      design: Type.Optional(Type.Boolean()),
      continuation: Type.Optional(Type.Boolean()),
      runId: Type.Optional(Type.String()),
      stepId: Type.Optional(Type.String()),
      transcript: Type.Optional(Type.Boolean()),
      before: Type.Optional(Type.Integer()),
      page: Type.Optional(
        Type.Integer({
          description:
            "Archived transcript page, as listed in the current transcript.",
        }),
      ),
    }),
    async execute(_id, raw, _signal, _update, ctx) {
      active(ctx);
      const input = nativeStatusToolInput(raw);
      if (input.design)
        return result(
          state.design
            ? designSummary(state.design)
            : "No current design choices.",
        );
      if (input.proposal)
        return result(
          state.proposal
            ? `${readableProposal(state.proposal)}\nPlan identity: ${state.proposal.digest}`
            : "No current pending proposal.",
        );
      const id =
        input.runId === undefined ? state.runId : decodeId(input.runId);
      if (!id)
        return result(
          "Cadence is enabled; no run yet. Continue clarifying the goal.",
        );
      if (input.continuation) {
        const seen = await observe(ctx, id);
        return result(
          "absent" in seen
            ? "No retained observation of this run."
            : JSON.stringify(continuationStatus(seen.run)),
        );
      }
      if (input.before !== undefined && !input.stepId) {
        await connect(ctx, false);
        const page = value(
          await client().workbenchRead({
            kind: "workflow",
            id,
            before: input.before,
          }),
        );
        if (
          page.kind !== "workflow" ||
          page.response.type !== "run" ||
          page.response.run.id !== id
        )
          throw new ContractError("invalid");
        return result(summarize(page.response.run));
      }
      if (input.stepId) {
        const seen = await observe(ctx, id);
        if (
          "absent" in seen ||
          (!seen.run.steps.some((s) => s.id === input.stepId) &&
            !(seen.run.stepsBefore ?? 0))
        )
          throw new Error(
            `Step ${input.stepId} does not belong to selected run ${id}. Supply the exact runId and stepId from the research result; no other run was searched.`,
          );
        await connect(ctx, false);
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
        const detail = value(
          await client().workbenchRead({
            kind: "workflow-detail",
            id,
            stepId: input.stepId,
          }),
        );
        if (
          detail.kind !== "file" ||
          detail.path !== `workflow/${id}/${input.stepId}`
        )
          throw new ContractError("invalid");
        return result(detail.text);
      }
      const seen = await observe(ctx, id);
      if ("absent" in seen) {
        if (id !== state.runId)
          return result(
            `Run ${id} is not known to this owner. Current selection was not changed.`,
          );
        status("ready");
        return result(`${forget(id)}Continue normally.`);
      }
      const run = seen.run;
      if (id === state.runId && ["running", "queued"].includes(run.status))
        watch(ctx, run.id);
      if (id === state.runId && run.status === "unknown")
        acknowledgedUnknown = run.id;
      return result(
        `${summarize(run)}${run.status === "unknown" && id === state.runId ? "\nThis explicit observation is recorded: research or a new plan may now continue. A new plan observes the current files; nothing about this run is assumed." : ""}`,
      );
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
        { action: "cancel", runId },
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
      // Preference selection must never block observation/cancellation or the picker.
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
      current();
      // An explicit selection may atomically rewrite a corrupt preference.
      new CadencePreferences(agentDir()).choose(choice);
      warnedPreferences = false;
      state.proposal = null;
      permission = undefined;
      persist();
      return result(
        "Cadence model preference saved. It does not copy credentials or change an already accepted run.",
      );
    },
  });
}
