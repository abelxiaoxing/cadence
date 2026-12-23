/** Automatic concise session titling for interactive Pi TUI sessions.
 * Uses the session's own model with thinking disabled (or at its lowest
 * supported level), never overwrites a user-set name, and never blocks or
 * fails the foreground turn. */
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  formatTitleConversationContext,
  generateSessionTitle,
  isAttachmentOnlyTitleInput,
  isLowSignalTitleInput,
  type TitleCompleter,
} from "./session-title.ts";

const DEFERRED_CAP = 64;
const MIN_ASSISTANT_FALLBACK_CHARS = 40;

export interface SessionAutoTitleOptions {
  complete?: TitleCompleter;
  onTitle?: (sessionId: string, title: string) => void;
  timeoutMs?: number;
}

interface PendingInput {
  sessionId: string;
  text: string;
  hasImages: boolean;
}

function extractMessageContent(content: unknown): {
  text: string;
  hasImages: boolean;
} {
  if (typeof content === "string") return { text: content, hasImages: false };
  if (!Array.isArray(content)) return { text: "", hasImages: false };
  const parts: string[] = [];
  let hasImages = false;
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const block = item as { type?: unknown; text?: unknown };
    if (block.type === "text" && typeof block.text === "string")
      parts.push(block.text);
    else if (block.type === "image") hasImages = true;
  }
  return { text: parts.join("\n"), hasImages };
}

function latestUserMessage(entries: readonly SessionEntry[]): {
  text: string;
  hasImages: boolean;
} | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "message" && entry.message.role === "user") {
      return extractMessageContent(entry.message.content);
    }
  }
  return null;
}

function latestExchange(
  entries: readonly SessionEntry[],
): { user: string; assistant: string } | null {
  let assistant = "";
  let user = "";
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message") continue;
    if (!assistant && entry.message.role === "assistant") {
      assistant = extractMessageContent(entry.message.content).text.trim();
    } else if (assistant && entry.message.role === "user") {
      user = extractMessageContent(entry.message.content).text.trim();
      break;
    }
  }
  if (!assistant || assistant.length < MIN_ASSISTANT_FALLBACK_CHARS)
    return null;
  return { user, assistant };
}

function resolveCompleter(
  ctx: ExtensionContext,
  override?: TitleCompleter,
): TitleCompleter | null {
  if (override) return override;
  const registry = ctx.modelRegistry as unknown as {
    streamSimple?: (
      model: Model<Api>,
      context: Context,
      options?: SimpleStreamOptions,
    ) => { result(): Promise<AssistantMessage> };
  };
  if (typeof registry?.streamSimple !== "function") return null;
  const streamSimple = registry.streamSimple.bind(registry);
  return (model, context, options) =>
    streamSimple(model, context, options).result();
}

export function registerSessionAutoTitle(
  pi: ExtensionAPI,
  options: SessionAutoTitleOptions = {},
): void {
  if (process.env.CADENCE_SUBAGENT_CHILD === "1") return;
  let retired = false;
  let pendingInput: PendingInput | undefined;
  let inFlight: { sessionId: string; abort: AbortController } | undefined;
  const deferred = new Set<string>();

  const cancelInFlight = () => {
    inFlight?.abort.abort();
    inFlight = undefined;
  };
  const rememberDeferred = (sessionId: string) => {
    deferred.add(sessionId);
    if (deferred.size > DEFERRED_CAP) {
      const oldest = deferred.values().next().value;
      if (oldest) deferred.delete(oldest);
    }
  };

  const launch = (
    ctx: ExtensionContext,
    sessionId: string,
    input: string,
    deferOnEmpty: boolean,
  ) => {
    if (retired || process.env.PI_OFFLINE === "1") return;
    if (ctx.sessionManager.getSessionName()) return;
    if (inFlight?.sessionId === sessionId) return;
    const model = ctx.model as Model<Api> | undefined;
    if (!model) return;
    const complete = resolveCompleter(ctx, options.complete);
    if (!complete) return;

    cancelInFlight();
    const abort = new AbortController();
    const task = { sessionId, abort };
    inFlight = task;

    void generateSessionTitle(input, model, complete, {
      signal: abort.signal,
      timeoutMs: options.timeoutMs,
    })
      .then((title) => {
        if (inFlight === task) inFlight = undefined;
        if (retired || abort.signal.aborted) return;
        if (ctx.sessionManager.getSessionId() !== sessionId) return;
        if (ctx.sessionManager.getSessionName()) {
          deferred.delete(sessionId);
          return;
        }
        if (!title) {
          if (deferOnEmpty) rememberDeferred(sessionId);
          return;
        }
        deferred.delete(sessionId);
        pi.setSessionName(title);
        options.onTitle?.(sessionId, title);
      })
      .catch(() => {
        if (inFlight === task) inFlight = undefined;
      });
  };

  pi.on("input", (event, ctx) => {
    if (retired || ctx.mode !== "tui" || !ctx.hasUI) return;
    try {
      pendingInput = {
        sessionId: ctx.sessionManager.getSessionId(),
        text: event.text,
        hasImages: Boolean(event.images?.length),
      };
    } catch {
      /* Input observation is optional. */
    }
  });

  pi.on("agent_start", (_event, ctx) => {
    if (retired || ctx.mode !== "tui" || !ctx.hasUI) return;
    try {
      const sessionId = ctx.sessionManager.getSessionId();
      const input =
        pendingInput && pendingInput.sessionId === sessionId
          ? pendingInput
          : undefined;
      pendingInput = undefined;
      if (ctx.sessionManager.getSessionName()) {
        deferred.delete(sessionId);
        return;
      }
      const message =
        input ?? latestUserMessage(ctx.sessionManager.getBranch());
      if (!message) return;
      if (isAttachmentOnlyTitleInput(message.text, message.hasImages)) {
        rememberDeferred(sessionId);
        return;
      }
      if (isLowSignalTitleInput(message.text)) return;
      launch(ctx, sessionId, message.text, true);
    } catch {
      /* Titling never interferes with the interactive turn. */
    }
  });

  pi.on("agent_settled", (_event, ctx) => {
    pendingInput = undefined;
    if (retired || ctx.mode !== "tui" || !ctx.hasUI) return;
    try {
      const sessionId = ctx.sessionManager.getSessionId();
      if (!deferred.has(sessionId)) return;
      if (ctx.sessionManager.getSessionName()) {
        deferred.delete(sessionId);
        return;
      }
      if (inFlight?.sessionId === sessionId) return;
      deferred.delete(sessionId);
      const exchange = latestExchange(ctx.sessionManager.getBranch());
      if (!exchange) return;
      const contextText = formatTitleConversationContext([
        ...(exchange.user
          ? [{ role: "user" as const, text: exchange.user }]
          : []),
        { role: "assistant" as const, text: exchange.assistant },
      ]);
      if (!contextText) return;
      launch(ctx, sessionId, contextText, false);
    } catch {
      /* Deferred titling is best-effort. */
    }
  });

  pi.on("session_before_switch", () => {
    pendingInput = undefined;
    cancelInFlight();
  });

  pi.on("session_start", () => {
    pendingInput = undefined;
    cancelInFlight();
  });

  pi.on("session_shutdown", () => {
    retired = true;
    pendingInput = undefined;
    deferred.clear();
    cancelInFlight();
  });
}
