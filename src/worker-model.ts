import type { Message } from "@earendil-works/pi-ai";
import type {
  estimateTokens,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ImageProjection } from "./tool-image-budget.ts";
import { GenerationWindow } from "./worker-generation.ts";
import {
  bool,
  type CaptureEvent,
  canonicalJson,
  closed,
  decodeModelRetry,
  integer,
  list,
  type ModelActivity,
  type ModelMetrics,
  type ModelRetry,
  oneOf,
  text,
} from "./worker-public.ts";
import type { EngineerRecovery } from "./worker-recovery.ts";
import { own } from "./worker-redaction.ts";

/** Service exceptions only. Pi owns defaults and user/project setting merges.
 * No cache-warming requests or second provider retry layer in owned workers. */
export const WORKER_POLICY = Object.freeze({
  retry: { provider: { maxRetries: 0 as const } },
  cacheWarming: "off" as const,
});
export const WORKER_SETTINGS_BYTES = 32768 as const;

export interface WorkerRuntime {
  projectTrusted: boolean;
  tools: { edit: string[]; readonly: string[] };
  settings: {
    compaction: ReturnType<SettingsManager["getCompactionSettings"]>;
    retry: ReturnType<SettingsManager["getRetrySettings"]> & {
      provider: { maxRetries: 0; maxRetryDelayMs: number; timeoutMs?: number };
    };
    httpIdleTimeoutMs: number;
    websocketConnectTimeoutMs?: number;
    transport: ReturnType<SettingsManager["getTransport"]>;
    thinkingBudgets?: ReturnType<SettingsManager["getThinkingBudgets"]>;
    images: { autoResize: boolean; blockImages: boolean };
    shellPath?: string;
    shellCommandPrefix?: string;
    cacheWarming: "off";
  };
}

/** A worker the service runs unattended keeps asking a failing provider far
 * longer than an interactive session would: nobody is there to press retry, and
 * a rate limit or an outage of some minutes must not cost the work done so far.
 * A floor under Pi's own retry settings (about half an hour of backoff at its
 * default base delay), never applied when the user turned retries off.
 * Unattended edit workers (and shell-free knowledge workers) also receive the
 * readonly search/listing tools (`grep`, `find`, `ls`) already authorized on
 * `runtime.tools.readonly`, preserving any explicit Pi `defaultTools`
 * restriction while avoiding dozens of sequential `bash` grep/ls probes. */
export const UNATTENDED_RETRY = Object.freeze({
  maxRetries: 12 as const,
  maxAgentDelayMs: 300_000 as const,
});
export function unattendedRuntime(runtime: WorkerRuntime): WorkerRuntime {
  const edit = [...new Set([...runtime.tools.edit, ...runtime.tools.readonly])];
  const retry = runtime.settings.retry;
  const nextRetry = retry.enabled
    ? {
        ...retry,
        maxRetries: Math.max(retry.maxRetries, UNATTENDED_RETRY.maxRetries),
        maxAgentDelayMs: Math.max(
          retry.maxAgentDelayMs,
          UNATTENDED_RETRY.maxAgentDelayMs,
        ),
      }
    : retry;
  if (
    edit.length === runtime.tools.edit.length &&
    nextRetry.maxRetries === retry.maxRetries &&
    nextRetry.maxAgentDelayMs === retry.maxAgentDelayMs
  )
    return runtime;
  return decodeWorkerRuntime({
    ...runtime,
    tools: {
      ...runtime.tools,
      edit,
    },
    settings: {
      ...runtime.settings,
      retry: nextRetry,
    },
  });
}

/** Public SDK factories are the source of built-in/default tool identities. */
export function defaultWorkerTools(
  pi: Pick<
    typeof import("@earendil-works/pi-coding-agent"),
    "createCodingTools" | "createReadOnlyTools" | "createPowerShellTool"
  >,
  cwd: string,
): { edit: string[]; readonly: string[]; available: string[] } {
  const edit = pi.createCodingTools(cwd).map((tool) => tool.name);
  const readonly = pi.createReadOnlyTools(cwd).map((tool) => tool.name);
  return {
    edit,
    readonly,
    available: [
      ...new Set([...edit, ...readonly, pi.createPowerShellTool(cwd).name]),
    ],
  };
}

/** Pi settings files are not validated, so a settings' open thinkingBudgets
 * object can carry extension keys (xhigh/max) or malformed values straight
 * from JSON. The worker pipe keeps its strict closed four-key contract, so the
 * projection happens on this read side only: keep the supported keys, keep a
 * value only when it is a finite non-negative number, normalize it to a safe
 * integer, and omit the field when nothing survives. */
export function projectThinkingBudgets(value: unknown):
  | {
      minimal?: number;
      low?: number;
      medium?: number;
      high?: number;
    }
  | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const projected: {
    minimal?: number;
    low?: number;
    medium?: number;
    high?: number;
  } = {};
  for (const key of ["minimal", "low", "medium", "high"] as const) {
    const budget = (value as Record<string, unknown>)[key];
    if (typeof budget === "number" && Number.isFinite(budget) && budget >= 0)
      projected[key] = Math.min(Math.round(budget), Number.MAX_SAFE_INTEGER);
  }
  return Object.keys(projected).length ? projected : undefined;
}

/** Resolve a selected model through Pi's public getters, not a second merge or
 * settings-default implementation. Only execution preferences cross the pipe;
 * package/extension/auth/model discovery settings never do. */
export function resolveWorkerRuntime(
  manager: SettingsManager,
  model: { provider: string; id: string },
  defaults: { edit: string[]; readonly: string[]; available: string[] },
): WorkerRuntime {
  if (manager.drainErrors().length)
    throw new Error("Pi settings could not be read");
  const selected = manager.getDefaultTools();
  const tools = selected ?? defaults.edit;
  if (
    !Array.isArray(tools) ||
    tools.some(
      (name) =>
        typeof name !== "string" ||
        (!defaults.available.includes(name) &&
          (!/^[\w.-]+$/.test(name) || name.startsWith("cadence_"))),
    )
  )
    throw new Error("Invalid configured Pi tool name");
  const provider = manager.getProviderRetrySettings();
  const thinkingBudgets = projectThinkingBudgets(manager.getThinkingBudgets());
  return decodeWorkerRuntime({
    projectTrusted: manager.isProjectTrusted(),
    tools: {
      edit: tools,
      readonly:
        selected === undefined
          ? defaults.readonly
          : tools.filter((name) => defaults.readonly.includes(name)),
    },
    settings: {
      compaction: manager.getCompactionSettings(model),
      retry: {
        ...manager.getRetrySettings(),
        provider: {
          ...WORKER_POLICY.retry.provider,
          maxRetryDelayMs: provider.maxRetryDelayMs,
          ...(provider.timeoutMs === undefined
            ? {}
            : { timeoutMs: provider.timeoutMs }),
        },
      },
      httpIdleTimeoutMs: manager.getHttpIdleTimeoutMs(),
      ...(manager.getWebSocketConnectTimeoutMs() === undefined
        ? {}
        : {
            websocketConnectTimeoutMs: manager.getWebSocketConnectTimeoutMs(),
          }),
      transport: manager.getTransport(),
      ...(thinkingBudgets === undefined ? {} : { thinkingBudgets }),
      images: {
        autoResize: manager.getImageAutoResize(),
        blockImages: manager.getBlockImages(),
      },
      ...(manager.getShellPath() === undefined
        ? {}
        : { shellPath: manager.getShellPath() }),
      ...(manager.getShellCommandPrefix() === undefined
        ? {}
        : { shellCommandPrefix: manager.getShellCommandPrefix() }),
      cacheWarming: WORKER_POLICY.cacheWarming,
    },
  });
}

/** Closed, bounded private runtime snapshot; it grants no tool authority. */
export function decodeWorkerRuntime(value: unknown): WorkerRuntime {
  // JSON also removes omitted SDK getter fields. The wire owns plain data only.
  const v = JSON.parse(canonicalJson(value, WORKER_SETTINGS_BYTES));
  const o = closed(v, ["projectTrusted", "tools", "settings"]);
  const t = closed(o.tools, ["edit", "readonly"]);
  const r = o.settings;
  const s = closed(r, [
    "compaction",
    "retry",
    "httpIdleTimeoutMs",
    "transport",
    "images",
    "cacheWarming",
    ...[
      "websocketConnectTimeoutMs",
      "thinkingBudgets",
      "shellPath",
      "shellCommandPrefix",
    ].filter((key) => Object.hasOwn((r as object | null) ?? {}, key)),
  ]);
  const c = closed(s.compaction, [
    "enabled",
    "reserveTokens",
    "keepRecentTokens",
  ]);
  const retry = closed(s.retry, [
    "enabled",
    "maxRetries",
    "baseDelayMs",
    "maxAgentDelayMs",
    "provider",
  ]);
  const provider = closed(retry.provider, [
    "maxRetries",
    "maxRetryDelayMs",
    ...(Object.hasOwn((retry.provider as object | null) ?? {}, "timeoutMs")
      ? ["timeoutMs"]
      : []),
  ]);
  const images = closed(s.images, ["autoResize", "blockImages"]);
  const milliseconds = (val: unknown) => integer(val, 0, 2147483647);
  const names = (val: unknown) => {
    const result = list(val, 64, (name) => text(name, 128, true));
    if (new Set(result).size !== result.length)
      throw new Error("Duplicate Pi tool selection");
    return result;
  };
  let thinkingBudgets: WorkerRuntime["settings"]["thinkingBudgets"];
  if (s.thinkingBudgets !== undefined) {
    const rawBudgets = closed(
      s.thinkingBudgets,
      ["minimal", "low", "medium", "high"].filter((key) =>
        Object.hasOwn((s.thinkingBudgets as object | null) ?? {}, key),
      ),
    );
    const decodedBudgets: NonNullable<
      WorkerRuntime["settings"]["thinkingBudgets"]
    > = {};
    for (const key of ["minimal", "low", "medium", "high"] as const) {
      if (rawBudgets[key] !== undefined)
        decodedBudgets[key] = integer(rawBudgets[key], 0);
    }
    thinkingBudgets = decodedBudgets;
  }
  if (s.cacheWarming !== "off" || provider.maxRetries !== 0)
    throw new Error("Invalid service policy");
  return {
    projectTrusted: bool(o.projectTrusted),
    tools: { edit: names(t.edit), readonly: names(t.readonly) },
    settings: {
      compaction: {
        enabled: bool(c.enabled),
        reserveTokens: integer(c.reserveTokens, 0),
        keepRecentTokens: integer(c.keepRecentTokens, 0),
      },
      retry: {
        enabled: bool(retry.enabled),
        maxRetries: integer(retry.maxRetries, 0),
        baseDelayMs: milliseconds(retry.baseDelayMs),
        maxAgentDelayMs: milliseconds(retry.maxAgentDelayMs),
        provider: {
          maxRetries: 0,
          maxRetryDelayMs: milliseconds(provider.maxRetryDelayMs),
          ...(provider.timeoutMs === undefined
            ? {}
            : { timeoutMs: milliseconds(provider.timeoutMs) }),
        },
      },
      httpIdleTimeoutMs: milliseconds(s.httpIdleTimeoutMs),
      ...(s.websocketConnectTimeoutMs === undefined
        ? {}
        : {
            websocketConnectTimeoutMs: milliseconds(
              s.websocketConnectTimeoutMs,
            ),
          }),
      transport: oneOf(s.transport, [
        "auto",
        "sse",
        "websocket",
        "websocket-cached",
      ] as const),
      ...(thinkingBudgets === undefined ? {} : { thinkingBudgets }),
      images: {
        autoResize: bool(images.autoResize),
        blockImages: bool(images.blockImages),
      },
      ...(s.shellPath === undefined
        ? {}
        : { shellPath: text(s.shellPath, 4096) }),
      ...(s.shellCommandPrefix === undefined
        ? {}
        : { shellCommandPrefix: text(s.shellCommandPrefix, 8192) }),
      cacheWarming: "off",
    },
  };
}

export function describeWorkerRuntime(runtime: WorkerRuntime): string {
  const { settings: s, tools } = runtime;
  return `Pi runtime: project settings ${runtime.projectTrusted ? "trusted" : "not loaded"}; tools ${tools.edit.join(", ") || "none"}; readonly ${tools.readonly.join(", ") || "none"}; auto-compaction ${s.compaction.enabled ? "on" : "off"} (reserve ${s.compaction.reserveTokens}, keep ${s.compaction.keepRecentTokens}); request retries ${s.retry.enabled ? s.retry.maxRetries : "off"}; HTTP idle ${s.httpIdleTimeoutMs === 0 ? "disabled" : `${s.httpIdleTimeoutMs}ms`}; shell ${s.shellPath || s.shellCommandPrefix ? "configured" : "default"}. Provider retries and cache warming are off.`;
}

/** The actual normalized transcript at stream entry, not session history or
 * the provider-specific payload. No JSON copy or retained message references. */
function measureContext(
  messages: readonly Message[],
  metrics: ModelMetrics,
  estimate?: typeof estimateTokens,
) {
  let toolCalls = 0,
    toolTextBytes = 0,
    toolImages = 0,
    imageBytes = 0,
    tokens = 0;
  let toolMs: number | undefined;
  for (const message of messages) {
    if (estimate) tokens += estimate(message);
    if (message.role === "assistant") {
      for (const block of message.content)
        if (block.type === "toolCall") toolCalls++;
    } else if (message.role === "toolResult" || message.role === "user") {
      const tool = message.role === "toolResult";
      if (
        tool &&
        typeof message.durationMs === "number" &&
        Number.isFinite(message.durationMs) &&
        message.durationMs >= 0
      )
        toolMs = (toolMs ?? 0) + message.durationMs;
      if (typeof message.content === "string") continue;
      for (const block of message.content) {
        if (block.type === "image") {
          imageBytes += block.data.length; // ASCII base64, not decoded bytes.
          if (tool) toolImages++;
        } else if (tool) toolTextBytes += Buffer.byteLength(block.text);
      }
    }
  }
  metrics.messages = messages.length;
  metrics.toolCalls = toolCalls;
  metrics.toolTextBytes = toolTextBytes;
  if (toolMs !== undefined && Number.isSafeInteger(Math.round(toolMs)))
    metrics.toolMs = Math.round(toolMs);
  metrics.imageBytes = imageBytes;
  // The projection also knows about custom images Pi turned into user blocks.
  metrics.toolImages ??= toolImages;
  if (estimate && Number.isSafeInteger(tokens) && tokens >= 0)
    metrics.estimatedTokens = tokens;
}

function finishMetrics(metrics: ModelMetrics, message: unknown) {
  const stop = own(message, "stopReason");
  if (stop === "aborted" || stop === "length") metrics.failure = stop;
  if (stop === "error") {
    const status = metrics.httpStatus;
    const reason = own(message, "errorMessage");
    const text = typeof reason === "string" ? reason.slice(0, 512) : "";
    if (status === 401 || status === 403) metrics.failure = "auth";
    else if (status === 429) metrics.failure = "rate-limit";
    else if (
      /context_length_exceeded|maximum context length|context (?:window|length) exceeded|prompt is too long/i.test(
        text,
      )
    )
      metrics.failure = "context";
    else if (
      status === 408 ||
      status === 504 ||
      /\b(?:timeout|timed out|ETIMEDOUT)\b/i.test(text)
    )
      metrics.failure = "timeout";
    else if (status && status >= 500) metrics.failure = "server";
    else if (status && status >= 400) metrics.failure = "request";
    else metrics.failure = "error";
  }
  const usage = own(message, "usage");
  if (!usage || typeof usage !== "object") return;
  const cost = own(usage, "cost");
  if (
    cost &&
    typeof cost === "object" &&
    own(cost, "totalFromProvider") === true
  ) {
    const total = own(cost, "total");
    if (
      typeof total === "number" &&
      Number.isFinite(total) &&
      total >= 0 &&
      total <= 1_000_000_000
    )
      metrics.billedUsd = total;
  }
  // Pi also constructs an all-zero usage for providers that sent none.
  const keys = ["input", "output", "cacheRead", "cacheWrite"] as const;
  if (
    !keys.some((key) => {
      const value = own(usage, key);
      return (
        typeof value === "number" && Number.isSafeInteger(value) && value > 0
      );
    })
  )
    return;
  for (const key of keys) {
    const value = own(usage, key);
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      metrics[key] = value;
  }
}

/** Observation only: AgentSession owns classification, backoff and continuation.
 * Session listeners are synchronous. CaptureEmitter reserves/enqueues before
 * returning its promise; every rejection is handled without leaking SDK text. */
export class WorkerModelState {
  requestPrepared = false;
  actualResponseStatus: number | "UNKNOWN" = "UNKNOWN";
  retryAttempts = 0;
  progress: ModelRetry | null = null;
  /** The provider's words for the last failed request, as `describe` kept them. */
  reason = "";
  private readonly emit: (event: CaptureEvent) => unknown;
  private readonly fail: () => void;
  private readonly describe: (providerText: unknown) => string;
  private readonly estimate?: typeof estimateTokens;
  projection?: ImageProjection;
  private turnStarted = 0;
  private streamStarted = 0;
  private compactions = 0;
  private beforeTokens?: number;
  private afterTokens?: number;

  /** `describe` turns provider text into what may leave the worker (redacted,
   * bounded), or "" for nothing; without it no provider text is kept. */
  constructor(
    emit: (event: CaptureEvent) => unknown,
    fail: () => void,
    describe: (providerText: unknown) => string = () => "",
    estimate?: typeof estimateTokens,
  ) {
    this.emit = emit;
    this.fail = fail;
    this.describe = describe;
    this.estimate = estimate;
  }
  recovery?: EngineerRecovery;
  private turn = false;
  private sequence = 0;
  private activity?: ModelActivity;
  private window?: GenerationWindow;
  private lastPhase?: ModelActivity["phase"];
  private lastPublished = 0;

  /** The core opens one normal model request per turn. Summaries just await
   * result(); never give them a detector or inherit a previous request. */
  startActivity(messages?: readonly Message[], contextWindow?: number) {
    if (!this.turn) return;
    this.turn = false;
    this.lastPhase = undefined;
    this.streamStarted = performance.now();
    const metrics: ModelMetrics = {
      ...this.projection,
      prepareMs: Math.round(this.streamStarted - this.turnStarted),
      retry: this.retryAttempts,
      compactions: this.compactions,
    };
    this.projection = undefined;
    const request: ModelActivity = {
      metrics,
      sequence: ++this.sequence,
      phase: "waiting",
      startedAt: Date.now(),
      lastEventAt: null,
      lastDeltaAt: null,
      providerEvents: 0,
      textBytes: 0,
      toolInputBytes: 0,
      repetition: null,
    };
    if (
      contextWindow &&
      Number.isSafeInteger(contextWindow) &&
      contextWindow > 0
    )
      metrics.contextWindow = contextWindow;
    if (messages) {
      try {
        measureContext(messages, metrics, this.estimate);
      } catch {
        // An unmeasurable extension message must not block or retry a request.
      }
    }
    if (this.beforeTokens !== undefined)
      metrics.beforeTokens = this.beforeTokens;
    if (this.afterTokens !== undefined) metrics.afterTokens = this.afterTokens;
    this.activity = request;
    this.snapshot(request);
    const event = () => {
      if (this.activity !== request) return;
      request.providerEvents++;
      request.lastEventAt = Date.now();
      if (request.providerEvents === 1)
        metrics.firstEventMs = Math.round(
          performance.now() - this.streamStarted,
        );
      // The first parsed event may also be the last, with no Agent delta.
      this.snapshot(request, request.providerEvents === 1);
    };
    return Object.assign(event, {
      payload: () => {
        if (this.activity !== request || metrics.payloadMs !== undefined)
          return;
        metrics.payloadMs = Math.round(performance.now() - this.streamStarted);
        this.snapshot(request, true);
      },
      response: (status: number | "UNKNOWN") => {
        if (
          this.activity !== request ||
          status === "UNKNOWN" ||
          metrics.httpStatus === status
        )
          return;
        metrics.httpStatus = status;
        this.snapshot(request, true);
      },
    });
  }

  /** Throttle only unchanged phases. Transitions, the first provider event
   * and the first repetition publish immediately, without a timer. */
  private snapshot(request: ModelActivity, force = false): void {
    const now = performance.now();
    if (
      !force &&
      this.lastPhase === request.phase &&
      now - this.lastPublished < 15000
    )
      return;
    this.lastPhase = request.phase;
    this.lastPublished = now;
    try {
      Promise.resolve(
        this.emit({
          kind: "model-activity",
          request: {
            ...request,
            metrics: { ...request.metrics },
            repetition: request.repetition && { ...request.repetition },
          },
        }),
      ).catch(() => this.fail());
    } catch {
      this.fail();
    }
  }

  observe(event: unknown): void {
    const type = own(event, "type");
    if (type === "turn_start") {
      this.turn = true;
      this.turnStarted = performance.now();
      this.projection = undefined;
    }
    const boundary = type === "turn_end" || type === "agent_end";
    if (boundary) this.turn = false;
    const request = this.activity;
    if (!request) return;
    if (
      boundary ||
      (type === "message_end" &&
        own(own(event, "message"), "role") === "assistant")
    ) {
      // Retire the observer once, even when the assistant end was missing.
      // This is not evidence of a successful response or process closure.
      if (!boundary && request.metrics) {
        request.metrics.responseMs = Math.round(
          performance.now() - this.streamStarted,
        );
        finishMetrics(request.metrics, own(event, "message"));
      }
      this.activity = undefined;
      this.window?.reset(request);
      this.window = undefined;
      request.phase = "ended";
      this.snapshot(request);
      return;
    }
    if (type !== "message_update") return;
    const update = own(event, "assistantMessageEvent");
    const kind = own(update, "type");
    const previous = request.repetition;
    const continuing = previous?.continuing;
    if (kind !== "text_delta" && kind !== "toolcall_delta") {
      this.window?.reset(request);
      if (kind === "thinking_start" || kind === "thinking_delta") {
        request.phase = "thinking";
        if (kind === "thinking_delta") request.lastDeltaAt = Date.now();
        this.snapshot(request);
      } else if (continuing) this.snapshot(request, true);
      return;
    }
    const delta = own(update, "delta"),
      index = own(update, "contentIndex");
    if (typeof delta !== "string" || !delta || typeof index !== "number")
      return;
    request.lastDeltaAt = Date.now();
    request.phase = kind === "text_delta" ? "text" : "tool-input";
    if (
      request.phase === "text" &&
      request.metrics &&
      request.metrics.firstTextMs === undefined
    )
      request.metrics.firstTextMs = Math.round(
        performance.now() - this.streamStarted,
      );
    this.window ??= new GenerationWindow();
    this.window.append(request, request.phase, index, delta);
    if (this.recovery && this.window.sustained(request))
      this.recovery.interrupt();
    this.snapshot(
      request,
      previous !== request.repetition ||
        continuing !== request.repetition?.continuing,
    );
  }

  private publish(progress: ModelRetry | null): Promise<unknown> {
    this.progress = progress;
    try {
      return Promise.resolve(this.emit({ kind: "model-retry", progress }));
    } catch (error) {
      return Promise.reject(error);
    }
  }
  event(event: unknown): void {
    try {
      const type = own(event, "type");
      let pending: Promise<unknown> | undefined;
      if (
        type === "compaction_end" &&
        own(event, "aborted") === false &&
        (own(event, "reason") === "threshold" ||
          own(event, "reason") === "overflow")
      ) {
        const result = own(event, "result");
        if (result && typeof result === "object") {
          this.compactions++;
          const before = own(result, "tokensBefore");
          this.beforeTokens =
            typeof before === "number" &&
            Number.isSafeInteger(before) &&
            before >= 0
              ? before
              : undefined;
          const after = own(result, "estimatedTokensAfter");
          this.afterTokens =
            typeof after === "number" &&
            Number.isSafeInteger(after) &&
            after >= 0
              ? after
              : undefined;
        }
      } else if (type === "auto_retry_start") {
        this.reason = this.describe(own(event, "errorMessage"));
        const progress = decodeModelRetry({
          phase: "waiting",
          attempt: own(event, "attempt"),
          maxAttempts: own(event, "maxAttempts"),
          delayMs: own(event, "delayMs"),
          ...(this.reason ? { reason: this.reason } : {}),
        });
        this.retryAttempts = progress.attempt;
        pending = this.publish(progress);
      } else if (type === "auto_retry_end" && this.progress) {
        // This event is not proof of success, native closure or task completion.
        pending = this.publish(null);
      }
      pending?.catch(() => this.fail());
    } catch {
      this.fail();
    }
  }
  async beginRequest(): Promise<void> {
    // Each attempt owns its observations, including one that gets no response.
    this.requestPrepared = false;
    this.actualResponseStatus = "UNKNOWN";
    if (!this.progress) {
      this.retryAttempts = 0;
      return;
    }
    try {
      await this.publish({ ...this.progress, phase: "requesting", delayMs: 0 });
    } catch (error) {
      this.fail();
      throw error;
    }
  }
}

export interface OwnerAuthPayload {
  ok: true;
  apiKey?: string;
  headers?: Record<string, string | null>;
  baseUrl?: string;
  env?: Record<string, string>;
}

export interface OwnerAuthChannel {
  readonly connected?: boolean;
  on(event: "message", listener: (value: unknown) => void): unknown;
  on(event: "disconnect", listener: () => void): unknown;
  removeListener(event: "message", listener: (value: unknown) => void): unknown;
  removeListener(event: "disconnect", listener: () => void): unknown;
  send(
    message: { kind: "auth"; id: number },
    callback: (error: Error | null) => void,
  ): unknown;
}

/** One private, sequential request at a time. Replies contain credentials only
 * on the owner/child IPC pipe, never in capture or a tool result. No retry here.
 * SDK availability checks and prompt/request auth can overlap in ONE worker;
 * worker-reservation limits are not an admission limit for these callers.
 * Await their originals in order, keeping at most one owner request in flight.
 * Abort is owned by the session; disconnect is a real loss of its auth owner. */
export function ownerAuth(
  channel: OwnerAuthChannel,
  retain: (auth: OwnerAuthPayload) => void,
  fail: (reason: string) => void = () => {},
) {
  let sequence = 0;
  let pending:
    | {
        id: number;
        resolve: (auth: OwnerAuthPayload) => void;
        reject: (error: Error) => void;
      }
    | undefined;
  let tail: Promise<void> = Promise.resolve();
  let isClosed = false;
  const disconnect = () => {
    isClosed = true;
    if (pending) fail("owner-auth-lost");
    pending?.reject(new Error("Owner authentication channel disconnected"));
    pending = undefined;
  };
  const message = (value: unknown) => {
    const reply = value as {
      kind?: unknown;
      id?: unknown;
      ok?: unknown;
      auth?: OwnerAuthPayload;
    } | null;
    if (reply?.kind !== "auth" || !pending || reply.id !== pending.id) return;
    const waiting = pending;
    pending = undefined;
    if (!reply.ok || !reply.auth?.ok) {
      fail("owner-auth-refused");
      waiting.reject(new Error("Owner authentication refused"));
      return;
    }
    retain(reply.auth);
    waiting.resolve(reply.auth);
  };
  channel.on("message", message);
  channel.on("disconnect", disconnect);
  return {
    resolve(): Promise<OwnerAuthPayload> {
      if (isClosed || !channel.connected)
        return Promise.reject(new Error("Owner authentication unavailable"));
      const original = tail.then(
        () =>
          new Promise<OwnerAuthPayload>((resolve, reject) => {
            if (isClosed || !channel.connected) {
              reject(new Error("Owner authentication unavailable"));
              return;
            }
            const id = ++sequence;
            pending = { id, resolve, reject };
            try {
              channel.send({ kind: "auth", id }, (error) => {
                if (error) disconnect();
              });
            } catch {
              disconnect();
            }
          }),
      );
      tail = original.then(
        () => {},
        () => {},
      );
      return original;
    },
    close() {
      disconnect();
      channel.removeListener("message", message);
      channel.removeListener("disconnect", disconnect);
    },
  };
}
