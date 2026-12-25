import os from "node:os";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { registerActivity } from "./activity.ts";
import { registerAgentPanel } from "./agent-panel.ts";
import { registerCadenceAgentFeed } from "./agent-panel-cadence.ts";
import { registerCadenceMode } from "./cadence-mode.ts";
import { registerHistoryShell } from "./history-shell.ts";
import { autostartNotice } from "./native-client.ts";
import { registerSessionAutoTitle } from "./session-auto-title.ts";
import { registerSessionSharing } from "./session-sharing.ts";
import { CONFIG_MISSING, startupCardLines } from "./startup-card.ts";
import { createCadenceFooterController } from "./tui-footer.ts";
import { activateCadenceTheme, isCadenceTheme } from "./tui-theme.ts";
import { registerCadenceToolRenderers } from "./tui-tool-renderers.ts";

/** Sole production composition. Discovery registers inert capabilities only;
 * actual host binding belongs to the readonly history shell’s session_start. */
export default function register(pi: ExtensionAPI): void {
  if (process.env.CADENCE_SUBAGENT_CHILD === "1") return;
  const activity = registerActivity(pi);
  registerSessionAutoTitle(pi, {
    onTitle: (sessionId, title) => activity.notifyTitle(sessionId, title),
  });
  registerHistoryShell(pi);
  registerCadenceMode(pi);
  // Readonly: notices the browser continuing the session this terminal holds.
  registerSessionSharing(pi);
  // Observes `subagent:*` bus events only; renders nothing until one arrives.
  registerAgentPanel(pi);
  // Publishes only this conversation's live workflow children; never starts work.
  registerCadenceAgentFeed(pi);
  let activeTuiCtx: ExtensionContext | undefined;
  const footer = createCadenceFooterController(pi);
  registerCadenceToolRenderers(pi, () =>
    isCadenceTheme(activeTuiCtx?.ui?.theme),
  );
  const syncTuiTheme = (ctx: ExtensionContext, activate = false) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) {
      activeTuiCtx = undefined;
      footer.reset();
      return;
    }
    activeTuiCtx = ctx;
    if (activate) activateCadenceTheme(ctx);
    footer.sync(ctx);
  };
  pi.on("agent_start", (_ev, ctx) => {
    syncTuiTheme(ctx);
  });
  pi.on("turn_start", (_ev, ctx) => {
    syncTuiTheme(ctx);
  });
  pi.on("turn_end", (_ev, ctx) => {
    syncTuiTheme(ctx);
    footer.refreshGit();
  });
  pi.on("agent_end", (_ev, ctx) => {
    syncTuiTheme(ctx);
    footer.refreshGit();
  });
  pi.on("session_shutdown", () => {
    activeTuiCtx = undefined;
    footer.reset();
  });
  pi.on("session_start", (_event, ctx) => {
    syncTuiTheme(ctx, true);
    if (!ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return;
    // Preserve independent, nonactivating configuration presentation. This
    // creates nothing and cannot discharge resources or override shell refusal.
    try {
      const lines = startupCardLines({
        cwd: ctx.cwd,
        home: os.homedir(),
        projectTrusted: ctx.isProjectTrusted(),
      });
      // An existing file's path is noise; a missing one says where to create it.
      const shown =
        lines.length > 1 && !lines[0].endsWith(CONFIG_MISSING)
          ? lines.slice(1)
          : lines;
      ctx.ui.notify(shown.join("\n"), "info");
      // A later info status replaces this card in Pi's TUI; a warning stays.
      const autostart = autostartNotice();
      if (autostart) ctx.ui.notify(autostart, "warning");
    } catch {
      // Presentation only; shell lifecycle still runs.
    }
  });
}
