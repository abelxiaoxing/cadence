import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  ContextWithSystemEvent,
  estimateTokens,
} from "@earendil-works/pi-coding-agent";
import type { ModelMetrics } from "./worker-public.ts";

type Messages = ContextWithSystemEvent["messages"];

// Only historical plain-text observations. Owner tools, writes, nested calls,
// attachments and extension-specific structures are never abbreviated.
const OBSERVATIONS = {
  read: true,
  grep: true,
  find: true,
  ls: true,
  bash: true,
  powershell: true,
};

/** Private to one in-memory assignment. Nothing here is an acceptance receipt,
 * persisted summary, tool permission or an instruction to dispatch work. */
export class WorkerContext {
  private readonly assignment: string;
  private readonly reserve: number;
  private feedback?: string;
  private restored = 0;

  constructor(assignment: string, reserve: number) {
    this.assignment = assignment;
    this.reserve = reserve;
  }

  /** Only the owner IPC reply, never a tool named like a checkpoint or an
   * assistant's claim about a check. New feedback supersedes the last blocker. */
  checkpoint(text: string) {
    this.feedback = text;
  }

  bind(agent: Pick<AgentSession["agent"], "transformContext">) {
    const previous = agent.transformContext;
    agent.transformContext = async (messages, signal) => {
      signal?.throwIfAborted();
      const restored = this.restore(messages);
      // Pass through both image filters and the original project hooks. Pi's
      // session and the input to the next compaction never contain these notes.
      return previous ? previous(restored, signal) : restored;
    };
  }

  private restore(messages: Messages): Messages {
    this.restored = 0;
    // Pi starts a compacted projection with the checkpoint system state
    // (if any), then the summary. Do not scan a growing uncompacted branch.
    const index = messages[0]?.role === "system" ? 1 : 0;
    if (messages[index]?.role !== "compactionSummary") return messages;
    let assignment = true,
      feedback = !!this.feedback;
    for (const message of messages) {
      if (message.role === "user") {
        const content = message.content;
        if (
          typeof content === "string"
            ? content === this.assignment
            : content.some(
                (block) =>
                  block.type === "text" && block.text === this.assignment,
              )
        )
          assignment = false;
      } else if (
        feedback &&
        message.role === "toolResult" &&
        message.toolName === "cadence_report" &&
        !message.isError &&
        message.content.some(
          (block) => block.type === "text" && block.text === this.feedback,
        )
      )
        feedback = false;
    }
    if (!assignment && !feedback) return messages;
    this.restored = Number(assignment) + Number(feedback);
    const copy = messages.slice();
    copy.splice(index, 0, {
      role: "custom",
      customType: "cadence-assignment",
      display: false,
      timestamp: messages[index].timestamp,
      content: [
        "Continuing the same assignment. The summary is not a receipt. Do not replay completed work.",
        assignment
          ? `Original assignment and constraints:\n${this.assignment}`
          : "",
        feedback
          ? `Latest owner checkpoint (not acceptance):\n${this.feedback}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
    return copy;
  }

  /** Reuse the C2 estimate of the actual provider-facing transcript. Adjust
   * only changed blocks; don't tokenize tool schemas/arguments a second time. */
  fold(
    messages: readonly Message[],
    metrics: ModelMetrics,
    estimate: typeof estimateTokens,
  ): Message[] | undefined {
    const { contextWindow, estimatedTokens } = metrics;
    if (contextWindow === undefined || estimatedTokens === undefined) return;
    const budget = Math.max(0, contextWindow - this.reserve);
    metrics.inputBudget = budget;
    metrics.beforeProjectionTokens = estimatedTokens;
    metrics.restoredEntries = this.restored;
    metrics.foldedResults = 0;
    if (estimatedTokens < budget * 0.5) return;
    const minimum = estimatedTokens >= budget * 0.85 ? 512 : 2048;
    if ((metrics.toolTextBytes ?? 0) < minimum) return;
    // Leave the entire latest batch available. Keep the first full copy as
    // the anchor: another read must not rewrite earlier references in the prefix.
    const last = messages.findLastIndex(
      (m) => m.role === "assistant" || m.role === "user",
    );
    // Pi replays system sections as patches. An explicit removal invalidates
    // earlier project instructions; never drop the source or a changed read.
    let rules: string | null | undefined;
    for (const message of messages) {
      if (
        message.role === "system" &&
        message.sections?.project_context !== undefined
      )
        rules = message.sections.project_context;
    }
    // Partition by tool and outcome before looking up the text. An interleaved
    // grep or failing command must not displace a read's original anchor.
    const seen = new Map<string, Map<string, ToolResultMessage>>();
    let result: Message[] | undefined;
    for (let i = 0; i < last; i++) {
      const message = messages[i];
      if (
        message.role !== "toolResult" ||
        !Object.hasOwn(OBSERVATIONS, message.toolName) ||
        message.nestedCalls ||
        message.content.length !== 1
      )
        continue;
      const block = message.content[0];
      if (block.type !== "text" || block.text.length < minimum) continue;
      let text: string;
      if (
        message.toolName === "read" &&
        !message.isError &&
        rules?.includes(block.text)
      ) {
        text = "[Identical text already in the current project instructions.]";
      } else {
        const key = message.isError
          ? `${message.toolName}:error`
          : message.toolName;
        let outputs = seen.get(key);
        if (!outputs) {
          outputs = new Map();
          seen.set(key, outputs);
        }
        const first = outputs.get(block.text);
        if (!first) {
          outputs.set(block.text, message);
          continue;
        }
        // IDs are provider-supplied. Keep opaque or long ones out of prose.
        if (!/^[\w.:-]{1,128}(?:\|[\w.:-]{1,128})?$/.test(first.toolCallId))
          continue;
        text = `[Identical ${message.isError ? "error" : "output"} to ${first.toolName} call ${first.toolCallId}.]`;
      }
      const replacement: ToolResultMessage = {
        ...message,
        content: [{ type: "text", text }],
      };
      result ??= messages.slice();
      result[i] = replacement;
      metrics.foldedResults++;
      metrics.estimatedTokens =
        (metrics.estimatedTokens ?? estimatedTokens) -
        estimate(message) +
        estimate(replacement);
      metrics.toolTextBytes =
        (metrics.toolTextBytes ?? 0) -
        Buffer.byteLength(block.text) +
        Buffer.byteLength(text);
    }
    return result;
  }
}
