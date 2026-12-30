import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import type {
  AgentBeforeSettleEvent,
  BoundaryResult,
} from "@earendil-works/pi-coding-agent";
import type { ModelMetrics } from "./worker-public.ts";

const STOPPED =
  "Cadence stopped sustained repetitive tool input before execution.";
const NOTICE =
  "Cadence runtime notice: The previous draft repeated tool input and was stopped before its tools ran. Do not replay completed work. Change approach: take ONE short step now. For inspection use read on one relevant file, not a shell chain. For repetitive data use a small authorized generator or focused edit, not literal copies.";
const MALFORMED_TOOL_CALL =
  /\bmalformed[_ ]tool[_ ]call\b|malformed\b[^.\n]*\btool call\b/iu;
const MALFORMED_NOTICE =
  "Cadence runtime notice: The previous tool call could not be parsed by the model provider and did not run. Retry cleanly with one valid tool call now.";
const MAX_MALFORMED_RETRIES = 2;

/** Owned by one in-memory Engineer, not a transport retry loop. The SDK alone
 * continues the session after the failed assistant has been captured. */
export class EngineerRecovery {
  private current?: AbortController;
  private stopped?: { message: AssistantMessage; parent: AbortSignal };
  private malformed?: { message: AssistantMessage; parent: AbortSignal };
  private used = false;
  private malformedRetries = 0;
  private readonly canceled: () => boolean;

  constructor(canceled: () => boolean) {
    this.canceled = canceled;
  }

  interrupt(): void {
    if (!this.canceled()) this.current?.abort();
  }

  /** A provider diagnostic mentioning a malformed call must not turn a
   * transport refusal into a second retry loop at the settle boundary. */
  ownsMalformed(
    message: AssistantMessage,
    failure: ModelMetrics["failure"],
  ): boolean {
    if (this.malformed?.message !== message) return false;
    if (failure === "error") return true;
    this.malformed = undefined;
    return false;
  }

  get generationStopped(): boolean {
    return !!this.stopped;
  }

  async request(
    parent: AbortSignal,
    start: (
      signal: AbortSignal,
    ) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
  ): Promise<AssistantMessageEventStream> {
    parent.throwIfAborted();
    if (this.canceled()) throw new Error("Engineer stopped");
    // A competing continuation cannot bypass this worker's exhausted budget.
    if (this.stopped) throw new Error(STOPPED);
    this.malformed = undefined;
    const child = new AbortController();
    const inner = await start(AbortSignal.any([parent, child.signal]));
    this.current = child;
    // Do not synthesize an early terminal event on abort. A queued success,
    // an actual provider failure and a parent cancellation all take precedence.
    const clear = () => {
      if (this.current === child) this.current = undefined;
    };
    const final = inner.result().then(
      (message) => {
        clear();
        if (
          message.stopReason === "error" &&
          typeof message.errorMessage === "string" &&
          // Keep ownership even when exhausted: trailing provider retry
          // advice must not open Pi's transport budget on the final refusal.
          MALFORMED_TOOL_CALL.test(message.errorMessage) &&
          !parent.aborted &&
          !this.canceled()
        ) {
          this.malformed = { message, parent };
          return message;
        }
        if (
          message.stopReason !== "aborted" ||
          !child.signal.aborted ||
          parent.aborted ||
          this.canceled()
        )
          return message;
        const failure: AssistantMessage = {
          ...message,
          stopReason: "error",
          errorMessage: STOPPED,
        };
        this.stopped = { message: failure, parent };
        return failure;
      },
      (error) => {
        clear();
        throw error;
      },
    );
    // A stream that throws while iterating may leave result() unawaited.
    void final.catch(() => {});
    async function* events(): AsyncGenerator<AssistantMessageEvent> {
      for await (const event of inner) {
        if (event.type === "error" && event.reason === "aborted") {
          const result = await final;
          if (result.stopReason === "error") {
            yield { type: "error", reason: "error", error: result };
            return;
          }
        }
        yield event;
      }
    }
    // Read through the original iterator on demand: no pump, duplicate queue
    // or independent lifetime. Both public consumers see the same final object.
    return new Proxy(inner, {
      get(target, key) {
        if (key === Symbol.asyncIterator) return events;
        if (key === "result") return () => final;
        return Reflect.get(target, key);
      },
    });
  }

  beforeSettle(event: AgentBeforeSettleEvent): BoundaryResult | undefined {
    const isStopped = !!this.stopped;
    const failure = this.stopped ?? this.malformed;
    if (
      !failure ||
      (isStopped && this.used) ||
      (!isStopped && this.malformedRetries >= MAX_MALFORMED_RETRIES) ||
      this.canceled() ||
      failure.parent.aborted ||
      event.outcome !== "error" ||
      event.continue ||
      event.entries.length ||
      event.context.pendingMessages.length
    )
      return;
    const last = event.context.contextEntries.at(-1)?.sourceEntry;
    // Never target by text, model tool IDs or an assumed session position.
    if (last?.type !== "message" || last.message !== failure.message) return;
    if (isStopped) {
      this.used = true;
      this.stopped = undefined;
    } else {
      this.malformedRetries++;
      this.malformed = undefined;
    }
    return {
      continue: true,
      entries: [
        { type: "context_edit", targetId: last.id, replacement: null },
        {
          type: "custom_message",
          customType: "cadence-generation",
          content: isStopped ? NOTICE : MALFORMED_NOTICE,
          display: false,
        },
      ],
    };
  }
}
