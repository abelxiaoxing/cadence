import type {
  AssistantMessage,
  isContextOverflow,
  retryDelayMs,
} from "@earendil-works/pi-ai";
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ModelMetrics } from "./worker-public.ts";

// Ceilings, not floors. A new failure class still spends the same Pi attempt
// counter. A timeout already consumed a whole wait; a throttle often did not.
const RETRIES = {
  "rate-limit": 6,
  server: 4,
  network: 3,
  timeout: 2,
  error: 2,
  auth: 0,
  quota: 0,
  request: 0,
  context: 0,
  length: 0,
  aborted: 0,
} as const;

type Failure = NonNullable<ModelMetrics["failure"]>;
type Pi = {
  isContextOverflow: typeof isContextOverflow;
  retryDelayMs: typeof retryDelayMs;
};

/** A successful transport can still terminate in an SSE or socket error.
 * Do not interpret arbitrary numbers (request IDs, token counts) as status. */
export function requestFailure(
  status: number | undefined,
  reason: string,
): Failure {
  const code =
    status && status >= 400
      ? status
      : Number(
          /^(?:HTTP(?:\/\d(?:\.\d)?)?\s+)?([45]\d\d)\b/i.exec(reason)?.[1] ??
            // Pi's formatProviderError can carry the only observable status.
            /^[\w .-]+ API error \(([45]\d\d)\):/i.exec(reason)?.[1],
        );
  if (
    code === 401 ||
    code === 403 ||
    /\b(?:invalid_api_key|unauthenticated|invalid (?:api key|credential)|authentication failed|permission denied)\b/i.test(
      reason,
    )
  )
    return "auth";
  if (
    /insufficient_quota|quota exceeded|out of budget|billing|monthly usage limit|subscription_sharing_(?:usage_limit|workplace_individual_usage_limit)_exceeded/i.test(
      reason,
    )
  )
    return "quota";
  if (
    /context_length_exceeded|maximum context length|context (?:window|length) exceeded|prompt is too long/i.test(
      reason,
    )
  )
    return "context";
  if (code === 429) return "rate-limit";
  if (code === 408 || code === 504 || code === 524) return "timeout";
  if ((code >= 400 && code < 500) || code === 501 || code === 505)
    return "request";
  if (code >= 500) return "server";
  if (
    /\b(?:invalid_request_error|invalid (?:request|parameter|argument)|unsupported (?:capability|model|parameter)|model_not_found|bad request)\b/i.test(
      reason,
    )
  )
    return "request";
  if (
    /rate.?limit|too many requests|throttling|resourceexhausted/i.test(reason)
  )
    return "rate-limit";
  if (/timeout|timed? out|ETIMEDOUT/i.test(reason)) return "timeout";
  if (
    /^terminated$|ECONN(?:RESET|ABORTED|REFUSED)|EPIPE|EAI_AGAIN|ENOTFOUND|fetch failed|network error|connection (?:error|lost|closed|reset|refused)|socket hang up|websocket (?:error|closed)|stream (?:ended|disconnected|was interrupted)|other side closed/i.test(
      reason,
    )
  )
    return "network";
  if (
    /overloaded|server_busy|service (?:temporarily )?unavailable|server error/i.test(
      reason,
    )
  )
    return "server";
  return "error";
}

/** Only consume the two public delay fields. No error-body guesses, header
 * retention, permissive parseFloat or arbitrary Date.parse input. */
export function retryAfterMs(
  headers: Record<string, string> | undefined,
): number | undefined {
  if (!headers) return;
  let delay: number | undefined;
  for (const key of Object.keys(headers)) {
    const name = key.toLowerCase();
    if (name !== "retry-after" && name !== "retry-after-ms") continue;
    const raw = headers[key];
    if (typeof raw !== "string") continue;
    const value = raw.trim();
    let ms: number;
    if (/^\d+(?:\.\d+)?$/.test(value)) {
      ms = Math.ceil(Number(value) * (name === "retry-after" ? 1000 : 1));
    } else {
      if (name !== "retry-after" || value.length !== 29) continue;
      const date = new Date(value);
      if (date.toUTCString() !== value) continue;
      ms = date.getTime() - Date.now();
    }
    if (ms > 0)
      delay = Math.min(Number.MAX_SAFE_INTEGER, Math.max(delay ?? 0, ms));
  }
  return delay;
}

/** Only on an unattended worker's private, in-memory manager. AgentSession
 * reads these settings after message_end, then owns classification, omission,
 * delay, cancellation and continuation. Never issue a request here. */
export class WorkerRetry {
  private readonly settings: SettingsManager;
  private readonly pi: Pi;
  private readonly admitted: ReturnType<SettingsManager["getRetrySettings"]>;
  private readonly compact: boolean;
  private overridden = false;

  constructor(settings: SettingsManager, pi: Pi) {
    this.settings = settings;
    this.pi = pi;
    this.admitted = settings.getRetrySettings();
    this.compact = settings.getCompactionEnabled();
  }

  restore() {
    if (!this.overridden) return;
    this.settings.applyOverrides({
      retry: this.admitted,
      compaction: { enabled: this.compact },
    });
    this.overridden = false;
  }

  finish(
    message: AssistantMessage,
    metrics: ModelMetrics,
    attempt: number,
    malformed: boolean,
  ) {
    if (message.stopReason !== "error" && message.stopReason !== "length")
      return;
    const overflow =
      metrics.failure !== "auth" &&
      metrics.failure !== "quota" &&
      metrics.failure !== "rate-limit" &&
      this.pi.isContextOverflow(message);
    if (overflow) metrics.failure = "context";
    const policy = this.admitted;
    const failure = metrics.failure ?? "error";
    const enabled = policy.enabled && policy.maxRetries > 0;
    const hint = metrics.retryAfterMs ?? 0;
    const maxRetries =
      enabled && !malformed && hint <= policy.maxAgentDelayMs
        ? Math.min(policy.maxRetries, RETRIES[failure])
        : 0;
    // Pin just this sleep, not the next attempt's exponential base. A hint
    // beyond the admitted ceiling stops here instead of retrying too early.
    const delay =
      maxRetries > attempt && hint > 0
        ? Math.max(hint, this.pi.retryDelayMs(policy, attempt + 1))
        : undefined;
    this.settings.applyOverrides({
      retry: {
        maxRetries,
        ...(delay === undefined
          ? {}
          : { baseDelayMs: delay, maxAgentDelayMs: delay }),
      },
      // A terminal request failure must not itself trigger another model call
      // for a threshold summary. Pi's overflow recovery has no backoff, so
      // never let ambiguous overflow text bypass a server's Retry-After.
      compaction: {
        enabled:
          this.compact &&
          enabled &&
          !hint &&
          (overflow || failure === "length"),
      },
    });
    this.overridden = true;
  }
}
