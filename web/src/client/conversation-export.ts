/** Readonly Markdown export for a modern Cadence conversation branch.
 * Reads all turns on the active branch via existing `conversation-turn` reads
 * (never writes to disk or starts an execution owner) and safely fences tool
 * summaries/snippets with `fencedCode`. */
import type {
  ChatStep,
  ChatTurnHeader,
} from "../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../src/service-client.ts";
import { fencedCode } from "../rich/code-fence";

export interface ExportableTurn {
  readonly ordinal: number;
  readonly header: ChatTurnHeader;
  readonly steps: readonly ChatStep[];
}

function inlineCode(text: string): string {
  const clean = text.replace(/\r?\n/g, " ");
  let maxRun = 0;
  for (const match of clean.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  const needsPad =
    clean.startsWith("`") ||
    clean.endsWith("`") ||
    (clean.startsWith(" ") && clean.endsWith(" ") && /[^ ]/.test(clean));
  return needsPad ? `${fence} ${clean} ${fence}` : `${fence}${clean}${fence}`;
}

export function formatConversationMarkdown(options: {
  title: string;
  turns: readonly ExportableTurn[];
}): string {
  const lines: string[] = [`# ${options.title || "Conversation"}`, ""];
  for (const turn of options.turns) {
    const time =
      turn.header.at > 0 ? new Date(turn.header.at).toISOString() : "";
    const model = turn.header.execution?.model
      ? `${turn.header.execution.model.provider}/${turn.header.execution.model.model}`
      : "";
    const userSteps = turn.steps.filter(
      (step) => step.role === "user" && step.text.trim() !== "",
    );
    const assistantSteps = turn.steps.filter((step) => step.role !== "user");
    if (userSteps.length > 0) {
      lines.push(`## User${time ? ` (${time})` : ""}`, "");
      for (const step of userSteps) lines.push(step.text.trim(), "");
    }
    if (assistantSteps.length > 0) {
      lines.push(`## Assistant${model ? ` (${model})` : ""}`, "");
      for (const step of assistantSteps) {
        if (step.role === "assistant" && step.text.trim() !== "") {
          lines.push(step.text.trim(), "");
        } else if (step.role === "tool") {
          const head = [step.name || "tool", step.target]
            .filter(Boolean)
            .join(" ");
          const state = step.error || step.state === "failed" ? " [error]" : "";
          lines.push(`> Tool: ${inlineCode(head)}${state}`, "");
          if (step.text.trim()) {
            lines.push(fencedCode(step.text.trim(), "plaintext"), "");
          }
        }
      }
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** Collect all turns on the current branch (merging already-loaded turns with
 * readonly `conversation-turn` fetches for any unloaded earlier ordinals). */
export async function exportConversationMarkdown(options: {
  client: Pick<ServiceClient, "workbenchRead">;
  conversationId: string;
  leaf: string | null;
  title: string;
  count: number;
  loadedTurns: readonly ExportableTurn[];
  signal?: AbortSignal;
}): Promise<string> {
  const byOrdinal = new Map<number, ExportableTurn>();
  for (const turn of options.loadedTurns) byOrdinal.set(turn.ordinal, turn);
  const total = Math.max(options.count, options.loadedTurns.length);
  for (let ordinal = 0; ordinal < total; ordinal++) {
    if (options.signal?.aborted) throw new Error("aborted");
    if (byOrdinal.has(ordinal)) continue;
    const reply = await options.client.workbenchRead(
      {
        kind: "conversation-turn",
        id: options.conversationId,
        leaf: options.leaf,
        ordinal,
        before: null,
      },
      options.signal,
    );
    if (reply.kind === "ok" && reply.value.kind === "conversation-turn") {
      byOrdinal.set(ordinal, {
        ordinal,
        header: reply.value.turn,
        steps: reply.value.steps,
      });
    }
  }
  const ordered = [...byOrdinal.values()].sort((a, b) => a.ordinal - b.ordinal);
  return formatConversationMarkdown({ title: options.title, turns: ordered });
}

export function triggerMarkdownDownload(title: string, markdown: string): void {
  const safeName =
    title
      .replace(/[^A-Za-z0-9\u4e00-\u9fff._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "conversation";
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = `${safeName}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
