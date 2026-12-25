/** Zern-styled Pi 1.11 tool renderers (`renderShell: "self"`).
 * Active only when the `cadence` theme is active; non-cadence themes and
 * edit/write tools delegate unchanged to Pi's built-in renderers (preserving
 * Pi's native syntax-highlighted diffs colored through `themes/cadence.json`). */
import type {
  ExtensionAPI,
  Theme,
  ToolRenderers,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import { isCadenceTheme } from "./tui-theme.ts";

type ToolRenderContext = Parameters<
  NonNullable<ToolRenderers["renderCall"]>
>[2];

const FRAMELESS_TOOLS = new Set(["read", "grep", "find", "ls"]);
const EXEC_TOOLS = new Set(["bash", "powershell"]);
const PREVIEW_OUTPUT_LINES = 8;

function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
  return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: sanitize single-line summaries
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]+/gu;

function oneLine(text: string): string {
  return text.replace(CONTROL_CHARS_RE, " ").replace(/ +/gu, " ").trim();
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function resultText(
  result: { content?: readonly unknown[] } | undefined,
): string {
  if (!result || !Array.isArray(result.content)) return "";
  const chunks: string[] = [];
  for (const part of result.content) {
    if (
      part &&
      typeof part === "object" &&
      "type" in part &&
      (part as { type: unknown }).type === "text" &&
      "text" in part &&
      typeof (part as { text: unknown }).text === "string"
    ) {
      chunks.push((part as { text: string }).text);
    }
  }
  return chunks.join("\n");
}

function extractExitCode(
  result: { details?: unknown; isError?: boolean } | undefined,
  text: string,
): number | undefined {
  const details = asRecord(result?.details);
  if (
    typeof details.exitCode === "number" &&
    Number.isInteger(details.exitCode)
  )
    return details.exitCode;
  if (result?.isError) {
    const match = /(?:^|\n)Command exited with code (-?\d+)\s*$/u.exec(text);
    if (match) return Number(match[1]);
  }
  if (result && !result.isError) return 0;
  return undefined;
}

function linesComponent(renderLines: (width: number) => string[]): Component {
  return {
    render(width: number): string[] {
      if (width <= 0) return [];
      return renderLines(width).map((line) => truncateToWidth(line, width));
    },
    invalidate() {},
  };
}

function framelessCallSummary(
  toolName: string,
  rawArgs: unknown,
): {
  icon: string;
  label: string;
  target: string;
} {
  const args = asRecord(rawArgs);
  if (toolName === "read") {
    const p = typeof args.path === "string" ? args.path : "";
    const offset = typeof args.offset === "number" ? args.offset : undefined;
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    const range =
      offset !== undefined && limit !== undefined
        ? `:${offset}-${offset + limit - 1}`
        : offset !== undefined
          ? `:${offset}`
          : "";
    return { icon: "📄", label: "Read", target: `${p}${range}` };
  }
  if (toolName === "grep") {
    const pattern = typeof args.pattern === "string" ? args.pattern : "";
    const p = typeof args.path === "string" ? args.path : "";
    return {
      icon: "🔍",
      label: "Grep",
      target: [pattern ? `/${pattern}/` : "", p].filter(Boolean).join(" "),
    };
  }
  if (toolName === "find") {
    const pattern = typeof args.pattern === "string" ? args.pattern : "";
    const p = typeof args.path === "string" ? args.path : "";
    return {
      icon: "🔎",
      label: "Find",
      target: [pattern, p].filter(Boolean).join(" "),
    };
  }
  const p = typeof args.path === "string" ? args.path : ".";
  return { icon: "📁", label: "Ls", target: p };
}

function buildFramelessRenderer(toolName: string): ToolRenderers {
  return {
    renderShell: "self",
    renderCall(args: unknown, theme: Theme, context: ToolRenderContext) {
      const pad = " ".repeat(Math.max(0, context.outputPad));
      const { icon, label, target } = framelessCallSummary(toolName, args);
      const dur = formatDuration(context.durationMs);
      const statusColor = context.isError
        ? "error"
        : context.isPartial
          ? "accent"
          : "success";
      const statusDot = context.isError ? "✘" : context.isPartial ? "⠋" : "✓";
      return linesComponent(() => {
        const line = [
          `${pad}${theme.fg(statusColor, statusDot)} ${icon} ${theme.bold(theme.fg("toolTitle", label))}`,
          target ? theme.fg("muted", oneLine(target)) : "",
          dur ? theme.fg("dim", dur) : "",
        ]
          .filter(Boolean)
          .join(" ");
        return [line];
      });
    },
    renderResult(
      result,
      options: ToolRenderResultOptions,
      theme: Theme,
      context: ToolRenderContext,
    ) {
      const pad = " ".repeat(Math.max(0, context.outputPad));
      const raw = resultText(result).trimEnd();
      const lines = raw ? raw.split(/\r?\n/u) : [];
      if (!options.expanded && !context.isError) {
        // Collapsed frameless read/grep/find/ls keeps everything in the single call row.
        return linesComponent(() => []);
      }
      const rail = theme.fg(context.isError ? "error" : "borderMuted", "│");
      const shown = options.expanded ? lines : lines.slice(0, 4);
      const remaining = lines.length - shown.length;
      return linesComponent(() => {
        const out = shown.map(
          (l) =>
            `${pad}${rail} ${theme.fg(context.isError ? "error" : "toolOutput", l)}`,
        );
        if (remaining > 0) {
          out.push(
            `${pad}${rail} ${theme.fg("dim", `… +${remaining} more lines`)}`,
          );
        }
        return out;
      });
    },
  };
}

function buildExecRenderer(toolName: string): ToolRenderers {
  return {
    renderShell: "self",
    renderCall(args: unknown, theme: Theme, context: ToolRenderContext) {
      const pad = " ".repeat(Math.max(0, context.outputPad));
      const a = asRecord(args);
      const cmd = typeof a.command === "string" ? oneLine(a.command) : toolName;
      const dur = formatDuration(context.durationMs);
      const railColor = context.isError
        ? "error"
        : context.isPartial
          ? "accent"
          : "success";
      const rail = theme.fg(railColor, "│");
      return linesComponent(() => {
        const head = [
          `${pad}${rail} ${theme.fg(railColor, "$")} ${theme.bold(theme.fg("toolTitle", cmd))}`,
          dur ? theme.fg("dim", dur) : "",
        ]
          .filter(Boolean)
          .join("  ");
        return [head];
      });
    },
    renderResult(
      result,
      options: ToolRenderResultOptions,
      theme: Theme,
      context: ToolRenderContext,
    ) {
      const pad = " ".repeat(Math.max(0, context.outputPad));
      const railColor = context.isError
        ? "error"
        : options.isPartial
          ? "accent"
          : "success";
      const rail = theme.fg(railColor, "│");
      const raw = resultText(result).replace(/\r\n/gu, "\n").trimEnd();
      const lines = raw ? raw.split("\n") : [];
      const exitCode = options.isPartial
        ? undefined
        : extractExitCode(
            { details: result.details, isError: context.isError },
            raw,
          );
      return linesComponent(() => {
        const out: string[] = [];
        if (lines.length > 0) {
          const shown = options.expanded
            ? lines
            : lines.length <= PREVIEW_OUTPUT_LINES
              ? lines
              : [
                  ...lines.slice(0, 3),
                  `… (${lines.length - 6} lines hidden)`,
                  ...lines.slice(-3),
                ];
          for (const line of shown) {
            out.push(
              `${pad}${rail} ${theme.fg(context.isError ? "error" : "toolOutput", line)}`,
            );
          }
        }
        if (exitCode !== undefined) {
          const note =
            lines.length === 0
              ? `(no output, exit code ${exitCode})`
              : `exit code ${exitCode}`;
          out.push(
            `${pad}${rail} ${theme.fg(exitCode !== 0 || context.isError ? "error" : "dim", note)}`,
          );
        }
        return out;
      });
    },
  };
}

const CADENCE_TOOL_LABELS: Readonly<Record<string, [string, string]>> = {
  cadence_design: ["◆", "Design"],
  cadence_deliver: ["▶", "Deliver"],
  cadence_research: ["◎", "Research"],
  cadence_knowledge: ["▤", "Knowledge"],
  cadence_status: ["◉", "Status"],
  cadence_cancel: ["■", "Cancel"],
  cadence_model: ["◈", "Model"],
};

function cadenceSummaryTarget(toolName: string, rawArgs: unknown): string {
  const args = asRecord(rawArgs);
  if (toolName === "cadence_design") {
    const qs = Array.isArray(args.questions) ? args.questions.length : 0;
    const next = typeof args.next === "string" ? args.next : "";
    return [qs ? `${qs} question${qs === 1 ? "" : "s"}` : "", next]
      .filter(Boolean)
      .join(" · ");
  }
  if (toolName === "cadence_deliver") {
    return typeof args.goal === "string" ? oneLine(args.goal) : "";
  }
  if (toolName === "cadence_research") {
    const qs = Array.isArray(args.questions) ? args.questions.length : 0;
    return qs ? `${qs} question${qs === 1 ? "" : "s"}` : "";
  }
  if (typeof args.topic === "string") return oneLine(args.topic);
  if (typeof args.query === "string") return oneLine(args.query);
  if (typeof args.goal === "string") return oneLine(args.goal);
  return "";
}

function buildCadenceToolRenderer(toolName: string): ToolRenderers {
  const [icon, title] = CADENCE_TOOL_LABELS[toolName] ?? ["◇", toolName];
  return {
    renderShell: "self",
    renderCall(args: unknown, theme: Theme, context: ToolRenderContext) {
      const pad = " ".repeat(Math.max(0, context.outputPad));
      const target = cadenceSummaryTarget(toolName, args);
      const dur = formatDuration(context.durationMs);
      const railColor = context.isError
        ? "error"
        : context.isPartial
          ? "accent"
          : "success";
      return linesComponent(() => [
        [
          `${pad}${theme.fg(railColor, "│")} ${theme.fg("accent", icon)} ${theme.bold(theme.fg("toolTitle", title))}`,
          target ? theme.fg("muted", target) : "",
          dur ? theme.fg("dim", dur) : "",
        ]
          .filter(Boolean)
          .join(" "),
      ]);
    },
    renderResult(
      result,
      options: ToolRenderResultOptions,
      theme: Theme,
      context: ToolRenderContext,
    ) {
      const pad = " ".repeat(Math.max(0, context.outputPad));
      const rail = theme.fg(context.isError ? "error" : "borderMuted", "│");
      const raw = resultText(result).replace(/\r\n/gu, "\n").trim();
      if (!raw) return linesComponent(() => []);
      const lines = raw.split("\n");
      const shown = options.expanded ? lines : lines.slice(0, 2);
      const remaining = lines.length - shown.length;
      return linesComponent(() => {
        const out = shown.map(
          (l) =>
            `${pad}${rail} ${theme.fg(context.isError ? "error" : "muted", l)}`,
        );
        if (remaining > 0)
          out.push(`${pad}${rail} ${theme.fg("dim", `… +${remaining} lines`)}`);
        return out;
      });
    },
  };
}

/** Pure resolver helper exported for testing and extension wiring. */
export function resolveCadenceToolRenderer(
  toolName: string,
  active: boolean,
  next: () => ToolRenderers | undefined,
): ToolRenderers | undefined {
  if (!active) return next();
  // Keep Pi's native syntax-highlighted diff renderers for edit/write, tinted via cadence.json.
  if (toolName === "edit" || toolName === "write") return next();
  if (FRAMELESS_TOOLS.has(toolName)) return buildFramelessRenderer(toolName);
  if (EXEC_TOOLS.has(toolName)) return buildExecRenderer(toolName);
  if (toolName.startsWith("cadence_"))
    return buildCadenceToolRenderer(toolName);
  return next();
}

export function registerCadenceToolRenderers(
  pi: ExtensionAPI,
  isActive: () => boolean,
): void {
  if (typeof pi.registerToolRenderer !== "function") return;
  pi.registerToolRenderer((toolName, next) =>
    resolveCadenceToolRenderer(toolName, isActive(), next),
  );
}

/** Convenience helper checking whether a given theme enables Cadence tool rendering. */
export { isCadenceTheme };
