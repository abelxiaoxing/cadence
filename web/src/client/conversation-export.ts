/** Readonly Markdown export for a modern Cadence conversation branch.
 * Reads all turns on the active branch via existing `conversation-turn` reads
 * (paging backward when a turn exceeds `STEP_READ`, never writing to disk or
 * starting an execution owner) and safely fences tool summaries/snippets with
 * `fencedCode`. */
import {
  type ChatStep,
  type ChatTurnHeader,
  STEP_READ,
} from "../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../src/service-client.ts";
import { fencedCode } from "../rich/code-fence";

export interface ExportableTurn {
  readonly ordinal: number;
  readonly header: ChatTurnHeader;
  readonly steps: readonly ChatStep[];
  /** Set when one or more step pages of this turn could not be read. */
  readonly incomplete?: boolean;
  readonly detail?: (
    step: number,
    parts: number,
    signal: AbortSignal,
  ) => Promise<{ text: string; args: string }>;
}

export interface ConversationExportStats {
  /** Number of user/assistant/tool steps that remained truncated in the export. */
  truncatedSteps: number;
  /** Number of turns whose step pages could not all be read. */
  incompleteTurns: number;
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
    if (turn.incomplete) {
      lines.push(
        "> *[Earlier steps in this turn could not be read during export.]*",
        "",
      );
    }
    const userSteps = turn.steps.filter(
      (step) => step.role === "user" && step.text.trim() !== "",
    );
    const assistantSteps = turn.steps.filter((step) => step.role !== "user");
    if (userSteps.length > 0) {
      lines.push(`## User${time ? ` (${time})` : ""}`, "");
      for (const step of userSteps) {
        lines.push(step.text.trim(), "");
        if (step.clipped) lines.push("> *[Message truncated in export.]*", "");
      }
    }
    if (assistantSteps.length > 0) {
      lines.push(`## Assistant${model ? ` (${model})` : ""}`, "");
      for (const step of assistantSteps) {
        if (step.role === "assistant" && step.text.trim() !== "") {
          lines.push(step.text.trim(), "");
          if (step.clipped)
            lines.push("> *[Message truncated in export.]*", "");
        } else if (step.role === "tool") {
          const head = [step.name || "tool", step.target]
            .filter(Boolean)
            .join(" ");
          const state = step.error || step.state === "failed" ? " [error]" : "";
          lines.push(`> Tool: ${inlineCode(head)}${state}`, "");
          if (step.text.trim()) {
            lines.push(fencedCode(step.text.trim(), "plaintext"), "");
          }
          if (step.clipped) {
            lines.push("> *[Tool output truncated in export.]*", "");
          }
        }
      }
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

async function loadUnloadedTurn(options: {
  client: Pick<ServiceClient, "workbenchRead">;
  conversationId: string;
  leaf: string | null;
  ordinal: number;
  signal?: AbortSignal;
}): Promise<{
  turn: ExportableTurn;
  stepIndices: number[];
  incomplete: boolean;
} | null> {
  const { client, conversationId, leaf, ordinal, signal } = options;
  const latestReply = await client.workbenchRead(
    {
      kind: "conversation-turn",
      id: conversationId,
      leaf,
      ordinal,
      before: null,
    },
    signal,
  );
  if (
    latestReply.kind !== "ok" ||
    latestReply.value.kind !== "conversation-turn" ||
    latestReply.value.ordinal !== ordinal ||
    latestReply.value.leaf !== leaf
  )
    return null;
  const latest = latestReply.value;
  const header = latest.turn;
  const totalSlots = Math.max(header.steps, latest.start + latest.steps.length);
  const slots: (ChatStep | undefined)[] = Array.from({ length: totalSlots });
  for (let i = 0; i < latest.steps.length; i++) {
    slots[latest.start + i] = latest.steps[i];
  }
  let incomplete = false;
  let end = latest.start;
  while (end > 0) {
    if (signal?.aborted) throw new Error("aborted");
    const pageReply = await client.workbenchRead(
      {
        kind: "conversation-turn",
        id: conversationId,
        leaf,
        ordinal,
        before: end,
      },
      signal,
    );
    if (
      pageReply.kind !== "ok" ||
      pageReply.value.kind !== "conversation-turn" ||
      pageReply.value.ordinal !== ordinal ||
      pageReply.value.leaf !== leaf ||
      pageReply.value.turn.id !== header.id ||
      pageReply.value.turn.steps !== header.steps
    ) {
      incomplete = true;
      break;
    }
    const page = pageReply.value;
    if (page.start >= end || page.steps.length === 0) {
      incomplete = true;
      break;
    }
    for (let i = 0; i < page.steps.length; i++) {
      const at = page.start + i;
      if (at < end) slots[at] = page.steps[i];
    }
    end = Math.min(page.start, end - Math.min(STEP_READ, page.steps.length));
  }
  const steps: ChatStep[] = [];
  const stepIndices: number[] = [];
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    if (slot) {
      steps.push(slot);
      stepIndices.push(i);
    } else if (i < header.steps) {
      incomplete = true;
    }
  }
  return {
    turn: {
      ordinal,
      header,
      steps,
      ...(incomplete ? { incomplete: true } : {}),
    },
    stepIndices,
    incomplete,
  };
}

async function readFullStepText(options: {
  client: Pick<ServiceClient, "workbenchRead">;
  conversationId: string;
  leaf: string | null;
  turn: ExportableTurn;
  stepIndex: number;
  step: ChatStep;
  signal?: AbortSignal;
}): Promise<{ text: string; expanded: boolean }> {
  const { client, conversationId, leaf, turn, stepIndex, step, signal } =
    options;
  if (!step.clipped) return { text: step.text, expanded: true };
  if (
    step.parts <= 0 ||
    stepIndex >= turn.header.stable ||
    (step.role !== "user" && step.role !== "assistant")
  )
    return { text: step.text, expanded: false };
  try {
    if (turn.detail) {
      const full = await turn.detail(
        stepIndex,
        step.parts,
        signal ?? new AbortController().signal,
      );
      return full.text
        ? { text: full.text, expanded: true }
        : { text: step.text, expanded: false };
    }
    const parts: string[] = [];
    for (let part = 0; part < step.parts; part++) {
      if (signal?.aborted) throw new Error("aborted");
      const reply = await client.workbenchRead(
        {
          kind: "conversation-step",
          id: conversationId,
          leaf,
          turnId: turn.header.id,
          step: stepIndex,
          part,
        },
        signal,
      );
      if (reply.kind !== "ok" || reply.value.kind !== "conversation-step")
        return { text: step.text, expanded: false };
      const value = reply.value;
      if (
        value.turnId !== turn.header.id ||
        value.step !== stepIndex ||
        value.part !== part
      )
        return { text: step.text, expanded: false };
      if (
        (step.renderId &&
          value.item.renderId &&
          value.item.renderId !== step.renderId) ||
        (step.version &&
          value.item.version &&
          value.item.version !== step.version)
      )
        return { text: step.text, expanded: false };
      parts.push(value.item.text);
    }
    const joined = parts.join("");
    return joined
      ? { text: joined, expanded: true }
      : { text: step.text, expanded: false };
  } catch (err) {
    if (signal?.aborted) throw err;
    return { text: step.text, expanded: false };
  }
}

/** Collect all turns on the current branch (merging already-loaded turns with
 * readonly `conversation-turn` paged fetches for any unloaded earlier ordinals,
 * and completing clipped stable user/assistant steps via `conversation-step`). */
export async function exportConversationMarkdown(options: {
  client: Pick<ServiceClient, "workbenchRead">;
  conversationId: string;
  leaf: string | null;
  title: string;
  count: number;
  loadedTurns: readonly ExportableTurn[];
  signal?: AbortSignal;
  onStats?(stats: ConversationExportStats): void;
}): Promise<string> {
  const byOrdinal = new Map<
    number,
    { turn: ExportableTurn; stepIndices: number[] }
  >();
  for (const turn of options.loadedTurns) {
    byOrdinal.set(turn.ordinal, {
      turn,
      stepIndices: turn.steps.map((_, i) => i),
    });
  }
  const stats: ConversationExportStats = {
    truncatedSteps: 0,
    incompleteTurns: 0,
  };
  const total = Math.max(options.count, options.loadedTurns.length);
  for (let ordinal = 0; ordinal < total; ordinal++) {
    if (options.signal?.aborted) throw new Error("aborted");
    if (byOrdinal.has(ordinal)) continue;
    const loaded = await loadUnloadedTurn({
      client: options.client,
      conversationId: options.conversationId,
      leaf: options.leaf,
      ordinal,
      signal: options.signal,
    });
    if (loaded) {
      if (loaded.incomplete) stats.incompleteTurns++;
      byOrdinal.set(ordinal, {
        turn: loaded.turn,
        stepIndices: loaded.stepIndices,
      });
    } else {
      stats.incompleteTurns++;
    }
  }
  const ordered = [...byOrdinal.values()].sort(
    (a, b) => a.turn.ordinal - b.turn.ordinal,
  );
  const expanded: ExportableTurn[] = [];
  for (const { turn, stepIndices } of ordered) {
    if (options.signal?.aborted) throw new Error("aborted");
    const hasClipped = turn.steps.some((step) => step.clipped);
    if (!hasClipped) {
      expanded.push(turn);
      continue;
    }
    const steps: ChatStep[] = [];
    for (let i = 0; i < turn.steps.length; i++) {
      const step = turn.steps[i];
      const stepIndex = stepIndices[i] ?? i;
      if (!step.clipped) {
        steps.push(step);
        continue;
      }
      if (step.role === "tool") {
        stats.truncatedSteps++;
        steps.push(step);
        continue;
      }
      if (step.role !== "user" && step.role !== "assistant") {
        // Non-exported roles (such as `thinking`) do not affect exported output.
        steps.push(step);
        continue;
      }
      const res = await readFullStepText({
        client: options.client,
        conversationId: options.conversationId,
        leaf: options.leaf,
        turn,
        stepIndex,
        step,
        signal: options.signal,
      });
      if (res.expanded) {
        steps.push({ ...step, text: res.text, clipped: false });
      } else {
        if (step.text.trim() !== "") stats.truncatedSteps++;
        steps.push(step);
      }
    }
    expanded.push({ ...turn, steps });
  }
  options.onStats?.(stats);
  return formatConversationMarkdown({ title: options.title, turns: expanded });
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
    try {
      link.click();
    } finally {
      link.remove();
    }
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
