/** Compact Zern-styled Pi TUI footer activated only under the `cadence` theme.
 * Displays model/provider/thinking, folder, Git branch & dirty counters,
 * context usage, cumulative session cost, and preserves third-party extension
 * statuses. Switching away from `cadence` restores Pi's default footer. */
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  observeWorkspaceGit,
  type WorkspaceGitObservation,
} from "./service/workspace-git.ts";
import { isCadenceTheme } from "./tui-theme.ts";

export interface CadenceFooterOptions {
  observeGit?: (cwd: string) => Promise<WorkspaceGitObservation>;
  onThemeExit?: () => void;
}

function formatCompactTokens(count: number): string {
  if (count < 1000) return String(Math.round(count));
  if (count < 10_000)
    return `${(count / 1000).toFixed(1).replace(/\.0$/u, "")}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000)
    return `${(count / 1_000_000).toFixed(1).replace(/\.0$/u, "")}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

function folderLabel(cwd: string): string {
  const cleaned = cwd.replace(/[\\/]+$/u, "");
  if (!cleaned) return cwd || ".";
  const base = path.basename(cleaned);
  return base || cleaned;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: collapse terminal controls inside single-line status segments
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]+/gu;

function sanitizeInline(text: string): string {
  return text.replace(CONTROL_CHARS_RE, " ").replace(/ +/gu, " ").trim();
}

function readCostFromUsage(usage: unknown): number {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return 0;
  const cost = (usage as { cost?: unknown }).cost;
  if (!cost || typeof cost !== "object" || Array.isArray(cost)) return 0;
  const total = (cost as { total?: unknown }).total;
  return typeof total === "number" && Number.isFinite(total) && total > 0
    ? total
    : 0;
}

function sumSessionCost(ctx: ExtensionContext): number {
  const manager = ctx.sessionManager as
    | {
        getEntries?: () => readonly unknown[];
      }
    | undefined;
  const entries = manager?.getEntries?.();
  if (!Array.isArray(entries)) return 0;
  let total = 0;
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as {
      type?: unknown;
      usage?: unknown;
      message?: { role?: unknown; usage?: unknown };
    };
    if (
      entry.type === "usage" ||
      entry.type === "branch_summary" ||
      entry.type === "compaction"
    ) {
      total += readCostFromUsage(entry.usage);
    } else if (
      entry.type === "message" &&
      entry.message &&
      (entry.message.role === "assistant" ||
        entry.message.role === "toolResult")
    ) {
      total += readCostFromUsage(entry.message.usage);
    }
  }
  return total;
}

function formatModelBadge(
  pi: Pick<ExtensionAPI, "getThinkingLevel">,
  ctx: ExtensionContext,
  footerData: ReadonlyFooterDataProvider,
  theme: Theme,
): string {
  const activeModel = ctx.model;
  const showProvider = footerData.getAvailableProviderCount() > 1;
  const id = activeModel?.id || "no-model";
  const baseName =
    showProvider && activeModel?.provider
      ? `${activeModel.provider}/${id}`
      : id;
  let thinking = "";
  try {
    const level = pi.getThinkingLevel?.();
    if (level && level !== "off" && activeModel?.reasoning !== false) {
      thinking = `${theme.fg("dim", " · ")}${theme.fg("accent", level)}`;
    }
  } catch {
    // Mock/restricted API without thinking accessor.
  }
  return `${theme.bold(theme.fg("text", baseName))}${thinking}`;
}

export function createCadenceFooter(
  pi: Pick<ExtensionAPI, "getThinkingLevel">,
  ctx: ExtensionContext,
  tui: { requestRender(): void },
  theme: Theme,
  footerData: ReadonlyFooterDataProvider,
  options: CadenceFooterOptions = {},
): Component & { dispose(): void; refreshGit(): void } {
  const observeGit = options.observeGit ?? observeWorkspaceGit;
  let disposed = false;
  let gitInfo: WorkspaceGitObservation | undefined;
  let gitInFlight = false;
  let lastGitAt = 0;

  let cachedCostKey = "";
  let cachedCost = 0;

  const refreshGit = (force = false) => {
    if (disposed || gitInFlight || !ctx.cwd) return;
    const now = Date.now();
    if (!force && now - lastGitAt < 2000) return;
    gitInFlight = true;
    lastGitAt = now;
    void observeGit(ctx.cwd)
      .then((next) => {
        gitInFlight = false;
        if (disposed) return;
        const changed =
          !gitInfo ||
          gitInfo.available !== next.available ||
          gitInfo.branch !== next.branch ||
          gitInfo.detached !== next.detached ||
          gitInfo.dirty !== next.dirty ||
          gitInfo.untracked !== next.untracked ||
          gitInfo.ahead !== next.ahead ||
          gitInfo.behind !== next.behind;
        gitInfo = next;
        if (changed) tui.requestRender();
      })
      .catch(() => {
        gitInFlight = false;
      });
  };

  const unsubscribeBranch = footerData.onBranchChange?.(() => refreshGit(true));
  refreshGit(true);

  const sessionCost = () => {
    const sm = ctx.sessionManager as
      | {
          getSessionId?: () => string;
          getLeafId?: () => string | null;
          getEntryCount?: () => number;
        }
      | undefined;
    const key = `${sm?.getSessionId?.() ?? ""}:${sm?.getLeafId?.() ?? ""}:${sm?.getEntryCount?.() ?? -1}`;
    if (key !== cachedCostKey) {
      cachedCostKey = key;
      cachedCost = sumSessionCost(ctx);
    }
    return cachedCost;
  };

  const buildGitSegment = (): string => {
    const fallbackBranch = footerData.getGitBranch?.();
    const branch = gitInfo?.available
      ? (gitInfo.branch ?? (gitInfo.detached ? "HEAD" : null))
      : fallbackBranch;
    if (!branch) return "";
    const parts = [theme.fg("muted", `⎇ ${branch}`)];
    if (gitInfo?.available) {
      if (gitInfo.dirty > 0)
        parts.push(theme.fg("warning", `●${gitInfo.dirty}`));
      if (gitInfo.untracked > 0)
        parts.push(theme.fg("dim", `?${gitInfo.untracked}`));
      if (gitInfo.ahead > 0)
        parts.push(theme.fg("success", `↑${gitInfo.ahead}`));
      if (gitInfo.behind > 0)
        parts.push(theme.fg("warning", `↓${gitInfo.behind}`));
    }
    return parts.join(" ");
  };

  const buildRightSegment = (): { core: string; extras: string[] } => {
    const items: string[] = [];
    const usage = ctx.getContextUsage?.();
    const window = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
    if (window > 0) {
      const pct = usage?.percent;
      const pctStr =
        pct !== null && pct !== undefined ? `${Math.round(pct)}%` : "?";
      const label = `ctx ${pctStr}/${formatCompactTokens(window)}`;
      items.push(
        pct !== null && pct !== undefined && pct > 90
          ? theme.fg("error", label)
          : pct !== null && pct !== undefined && pct > 70
            ? theme.fg("warning", label)
            : theme.fg("muted", label),
      );
    }
    const cost = sessionCost();
    if (cost > 0) {
      items.push(theme.fg("muted", `$${cost.toFixed(2)}`));
    }

    const statuses = footerData.getExtensionStatuses?.();
    let hasCadenceStatus = false;
    const extras: string[] = [];
    if (statuses) {
      for (const [key, raw] of statuses) {
        const text = sanitizeInline(raw);
        if (!text) continue;
        if (
          key.toLowerCase().includes("cadence") ||
          /\bcadence\b/iu.test(text)
        ) {
          hasCadenceStatus = true;
          items.push(theme.fg("accent", text));
        } else {
          extras.push(theme.fg("dim", text));
        }
      }
    }
    if (!hasCadenceStatus) {
      items.push(theme.fg("accent", "Cadence"));
    }
    return { core: items.join(theme.fg("dim", " · ")), extras };
  };

  return {
    refreshGit: () => refreshGit(true),
    invalidate() {},
    dispose() {
      disposed = true;
      unsubscribeBranch?.();
    },
    render(width: number): string[] {
      if (width <= 0) return [];
      if (!isCadenceTheme(theme)) {
        options.onThemeExit?.();
        return [];
      }
      const sep = theme.fg("dim", " │ ");
      const modelSeg = formatModelBadge(pi, ctx, footerData, theme);
      const folderSeg = theme.fg("muted", `📁 ${folderLabel(ctx.cwd)}`);
      const gitSeg = buildGitSegment();
      const left = [modelSeg, folderSeg, gitSeg].filter(Boolean).join(sep);

      const { core, extras } = buildRightSegment();
      const rightAll =
        extras.length > 0
          ? `${core}${theme.fg("dim", " · ")}${extras.join(theme.fg("dim", " · "))}`
          : core;

      const leftW = visibleWidth(left);
      const rightAllW = visibleWidth(rightAll);
      if (leftW + 2 + rightAllW <= width) {
        const gap = " ".repeat(width - leftW - rightAllW);
        return [truncateToWidth(`${left}${gap}${rightAll}`, width)];
      }

      // Two-line compact layout: line 1 = workspace/model/git, line 2 = ctx/cost/statuses.
      const line1 = truncateToWidth(left, width);
      const line2 = truncateToWidth(rightAll, width);
      return [line1, line2];
    },
  };
}

export interface CadenceFooterController {
  sync(ctx: ExtensionContext): boolean;
  refreshGit(): void;
  reset(): void;
}

export function createCadenceFooterController(
  pi: Pick<ExtensionAPI, "getThinkingLevel">,
  options: CadenceFooterOptions = {},
): CadenceFooterController {
  let installed = false;
  let activeFooter: { refreshGit(): void } | undefined;
  let exiting = false;

  const controller: CadenceFooterController = {
    sync(ctx: ExtensionContext): boolean {
      if (ctx.mode !== "tui" || !ctx.hasUI) {
        installed = false;
        activeFooter = undefined;
        return false;
      }
      const ui = ctx.ui as Partial<ExtensionContext["ui"]> | undefined;
      if (!ui || typeof ui.setFooter !== "function") return false;
      const cadence = isCadenceTheme(ui.theme);
      if (cadence) {
        if (!installed) {
          installed = true;
          exiting = false;
          ui.setFooter((tui, theme, footerData) => {
            const footer = createCadenceFooter(
              pi,
              ctx,
              tui,
              theme,
              footerData,
              {
                ...options,
                onThemeExit: () => {
                  if (exiting) return;
                  exiting = true;
                  queueMicrotask(() => {
                    exiting = false;
                    controller.sync(ctx);
                  });
                },
              },
            );
            activeFooter = footer;
            return footer;
          });
        }
        return true;
      }
      if (installed) {
        installed = false;
        activeFooter = undefined;
        ui.setFooter(undefined);
      }
      return false;
    },
    refreshGit() {
      activeFooter?.refreshGit();
    },
    reset() {
      installed = false;
      activeFooter = undefined;
      exiting = false;
    },
  };
  return controller;
}
