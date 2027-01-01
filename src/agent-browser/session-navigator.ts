/** Agent selection → readonly transcript navigation, adapted from
 * gotgenes/pi-packages @ 52854c12d590142e61a4f6a6947be9084035300d,
 * packages/pi-subagents/src/ui/session-navigator.ts (MIT).
 * See provenance/agent-browser-reuse.json and licenses/pi-subagents-MIT.txt.
 *
 * Cadence supplies entries rather than the upstream manager/file readers.
 * The upstream TranscriptPane and TranscriptContent own the reading experience;
 * Pi's SelectList replaces ui.select so a live list retains selection by id and
 * Esc returns to that same list without starting another modal interaction.
 * Under the `cadence` Zern theme, opening enters the active subagent transcript
 * directly with a horizontal subagent tab bar and leftmost Main tab at the bottom. */
import {
  getMarkdownTheme,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  isKeyRelease,
  matchesKey,
  SelectList,
  type TUI,
  type TuiMouseEvent,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { isCadenceTheme } from "../tui-theme.ts";
import { labeledRule } from "./labeled-rule.ts";
import type { BrowserSource, NavigationEntry } from "./source.ts";
import {
  type ReadingPosition,
  TranscriptPane,
  viewportRows,
} from "./transcript-pane.ts";

interface TabHitbox {
  startX: number;
  endX: number;
  target: string | null;
}

export class SessionNavigator implements Component {
  readonly capturesViewportInput = true;
  selected: string | undefined;
  viewing: string | undefined;
  private list: SelectList | undefined;
  private pane: TranscriptPane | undefined;
  private entries: NavigationEntry[] = [];
  private signature = "";
  private disposed = false;
  private tabBarY = -1;
  private tabHitboxes: TabHitbox[] = [];
  private readonly unsubscribe: () => void;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly keys: Pick<KeybindingsManager, "matches" | "getKeys">,
    private readonly source: BrowserSource,
    private readonly cwd: string,
    private readonly positions: Map<string, ReadingPosition>,
    private readonly done: () => void,
  ) {
    this.unsubscribe = source.subscribe(() => {
      if (!this.disposed) this.tui.requestRender();
    });
    this.refresh();
  }

  private get cadenceMode(): boolean {
    return isCadenceTheme(this.theme);
  }

  private refresh(): void {
    const entries = this.source.entries();
    const maxRows = Math.max(
      1,
      Math.min(10, viewportRows(this.tui.terminal.rows) - 3),
    );
    const signature = JSON.stringify([
      maxRows,
      this.cadenceMode,
      entries.map(({ id, label, card }) => [
        id,
        label,
        card?.elapsed,
        card?.toolCount,
        card?.status,
      ]),
    ]);
    if (this.signature === signature) return;
    this.signature = signature;
    const previousIndex = this.entries.findIndex(
      (entry) => entry.id === this.selected,
    );
    // Keep an already-open transcript as a reading snapshot, but release the
    // producer as soon as it leaves the live list. No historical rereads.
    if (this.viewing && !entries.some((entry) => entry.id === this.viewing)) {
      this.viewing = undefined;
      this.source.view(null);
    }
    this.entries = entries;
    const selectedIndex = entries.findIndex(
      (entry) => entry.id === this.selected,
    );
    const index =
      selectedIndex >= 0
        ? selectedIndex
        : Math.max(0, Math.min(previousIndex, entries.length - 1));
    this.selected = entries[index]?.id;
    this.list = new SelectList(
      entries.map(({ id, label }) => ({ value: id, label })),
      maxRows,
      {
        selectedPrefix: (text) => this.theme.fg("accent", text),
        selectedText: (text) => this.theme.inverse(text),
        description: (text) => this.theme.fg("muted", text),
        scrollInfo: (text) => this.theme.fg("dim", text),
        noMatch: (text) => this.theme.fg("dim", text),
      },
    );
    this.list.setSelectedIndex(index);
    this.list.onSelectionChange = (item) => {
      this.selected = item.value;
    };
    this.list.onSelect = (item) => this.open(item.value);
    this.list.onCancel = this.done;

    if (this.cadenceMode && !this.pane && this.selected) {
      this.openEntry(this.selected);
    }
  }

  private open(id: string): void {
    // Mouse input can still name a row painted before its end. Recheck that
    // exact id, rather than redirecting the click to a different live row.
    this.refresh();
    this.openEntry(id);
  }

  private openEntry(id: string): void {
    const entry = this.entries.find((candidate) => candidate.id === id);
    if (!entry) {
      this.tui.requestRender();
      return;
    }
    this.pane?.dispose();
    this.selected = id;
    this.viewing = id;
    let position = this.positions.get(id);
    if (!position) {
      position = { offset: 0, follow: true };
      this.positions.set(id, position);
    }
    const cadence = this.cadenceMode;
    this.pane = new TranscriptPane({
      tui: this.tui,
      theme: this.theme,
      keys: this.keys,
      source: entry.source,
      heading: entry.heading,
      cwd: this.cwd,
      position,
      markdownTheme: getMarkdownTheme(),
      done: () => {
        if (cadence) {
          this.done();
          return;
        }
        this.pane?.dispose();
        this.pane = undefined;
        this.viewing = undefined;
        this.source.view(null);
        this.refresh();
        this.tui.requestRender();
      },
    });
    this.source.view(id);
  }

  private switchTab(delta: -1 | 1): void {
    if (this.entries.length <= 1) return;
    const current = this.entries.findIndex(
      (entry) => entry.id === (this.viewing ?? this.selected),
    );
    const start = current >= 0 ? current : 0;
    const next = (start + delta + this.entries.length) % this.entries.length;
    const target = this.entries[next];
    if (target) this.openEntry(target.id);
  }

  private renderCadenceTabBar(width: number): string {
    const th = this.theme;
    const parts: string[] = [];
    let cursor = 0;
    const addTab = (text: string, target: string | null, active = false) => {
      const endX = cursor + visibleWidth(text);
      this.tabHitboxes.push({ startX: cursor, endX, target });
      parts.push(
        active ? th.bold(th.fg("warning", text)) : th.fg("muted", text),
      );
      cursor = endX + 1;
    };
    const main = "[ ◀ Main ]";
    const activeId = this.viewing ?? this.selected;
    const activeIndex = this.entries.findIndex(
      (entry) => entry.id === activeId,
    );
    if (activeIndex < 0) {
      addTab(truncateToWidth(main, width, "…"), null);
      return parts[0];
    }

    const mainCost = visibleWidth(main) + 1;
    const pill = (entry: NavigationEntry, active: boolean) => {
      // truncateToWidth can return a result wider than its budget when a
      // grapheme (e.g. a ZWJ emoji sequence with a trailing combining mark)
      // straddles the cut, so shrink the budget until the result fits.
      const fitWidth = (text: string, maxWidth: number, ellipsis: string) => {
        let budget = Math.max(0, maxWidth);
        let result = truncateToWidth(text, budget, ellipsis);
        while (budget > 0 && visibleWidth(result) > maxWidth) {
          budget--;
          result = truncateToWidth(text, budget, ellipsis);
        }
        return visibleWidth(result) <= maxWidth ? result : "";
      };
      const name = fitWidth(entry.card?.name ?? entry.heading.name, 18, "…");
      const meta = entry.card?.elapsed
        ? ` ${entry.card.elapsed}${entry.card.toolCount !== undefined ? `/${entry.card.toolCount}⚙` : ""}`
        : "";
      const marker = active ? "👁 " : "● ";
      const full = `[ ${marker}${name}${meta} ]`;
      if (!active || visibleWidth(full) + mainCost <= width) return full;
      // Drop metadata and framing before losing either control. If even the
      // compact pair won't fit, use the whole row for the active agent.
      if (visibleWidth(marker + name) + mainCost <= width) return marker + name;
      if (visibleWidth(full) <= width) return full;
      const room = width - visibleWidth(marker);
      if (room >= 3) return marker + fitWidth(name, room, "…");
      const short = fitWidth(name, width, width < 3 ? "" : "…");
      return visibleWidth(short) ? short : "…";
    };

    const active = this.entries[activeIndex];
    const label = pill(active, true);
    let needed = visibleWidth(label);
    if (mainCost + needed <= width) {
      addTab(main, null);
      needed += mainCost;
    }
    // Fit predecessors backwards from the active tab. Neither a neighbour nor
    // the overflow marker can displace an exactly fitting active label.
    const before: { text: string; id: string }[] = [];
    for (let i = activeIndex - 1; i >= 0 && needed < width; i--) {
      const entry = this.entries[i];
      const text = pill(entry, false);
      needed += visibleWidth(text) + 1;
      if (needed > width) break;
      before.push({ text, id: entry.id });
    }
    for (let i = before.length - 1; i >= 0; i--)
      addTab(before[i].text, before[i].id);
    addTab(label, active.id, true);
    for (
      let i = activeIndex + 1;
      i < this.entries.length && cursor < width;
      i++
    ) {
      const entry = this.entries[i];
      const text = pill(entry, false);
      if (cursor + visibleWidth(text) > width) {
        parts.push(th.fg("dim", ">"));
        break;
      }
      addTab(text, entry.id);
    }
    return parts.join(" ");
  }

  render(width: number): string[] {
    this.refresh();
    this.tabBarY = -1;
    this.tabHitboxes.length = 0;
    const rows = viewportRows(this.tui.terminal.rows);
    if (width <= 0 || !rows) return [];
    if (this.cadenceMode) {
      if (width < 6) {
        this.tabBarY = 0;
        return [this.renderCadenceTabBar(width)];
      }
      let lines: string[];
      if (!this.pane) {
        lines = [
          truncateToWidth(
            this.theme.fg("dim", "No agents running in this session"),
            width,
          ),
        ];
      } else {
        try {
          lines = this.pane.render(width, Math.max(1, rows - 2));
        } catch {
          lines = [
            truncateToWidth(
              "Transcript could not be rendered · Esc returns to main",
              width,
            ),
          ];
        }
      }
      if (lines.length < rows) {
        this.tabBarY = lines.length;
        lines.push(this.renderCadenceTabBar(width));
      }
      if (lines.length < rows)
        lines.push(
          truncateToWidth(
            this.theme.fg(
              "dim",
              "←/→ Tab switch agent · ↑↓ scroll · Esc back to main",
            ),
            width,
          ),
        );
      return lines;
    }

    if (this.pane) {
      try {
        return this.pane.render(width);
      } catch {
        return [
          truncateToWidth(
            "Transcript could not be rendered · Esc returns to agents",
            width,
          ),
        ];
      }
    }
    if (width < 6) return [truncateToWidth("Agents", width)];
    const at = this.entries.findIndex((entry) => entry.id === this.selected);
    return [
      labeledRule(
        width,
        (text) => this.theme.fg("border", text),
        ["Running agents"],
        [`${at + 1} / ${this.entries.length}`],
      ),
      ...(this.entries.length
        ? (this.list?.render(width) ?? [])
        : [
            truncateToWidth(
              this.theme.fg("dim", "No agents running in this session"),
              width,
            ),
          ]),
      truncateToWidth(
        this.theme.fg("dim", "↑↓ select · Enter view · Esc return to input"),
        width,
      ),
    ];
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    // An end can arrive between the last paint and Enter: never open a stale row.
    this.refresh();
    if (this.cadenceMode) {
      if (
        matchesKey(data, "escape") ||
        matchesKey(data, "q") ||
        matchesKey(data, "ctrl+c")
      ) {
        this.done();
        return;
      }
      if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) {
        this.switchTab(-1);
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "right") || matchesKey(data, "tab")) {
        this.switchTab(1);
        this.tui.requestRender();
        return;
      }
      if (this.pane) this.pane.handleInput(data);
      this.tui.requestRender();
      return;
    }
    if (this.pane) this.pane.handleInput(data);
    else this.list?.handleInput(data);
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEvent) {
    if (this.cadenceMode) {
      if (
        (event.type === "click" || event.type === "press") &&
        event.button === "left" &&
        this.tabBarY >= 0 &&
        event.y === this.tabBarY
      ) {
        const hit = this.tabHitboxes.find(
          (box) => event.x >= box.startX && event.x < box.endX,
        );
        if (hit) {
          if (hit.target === null) {
            if (event.type === "click") this.done();
            return { handled: true };
          }
          if (event.type === "click") {
            this.open(hit.target);
            this.tui.requestRender();
          }
          return { handled: true };
        }
      }
      return this.pane?.handleMouse(event);
    }
    if (this.pane) return this.pane.handleMouse(event);
    return this.list?.handleMouse({
      ...event,
      y: event.y - 1,
      height: Math.max(0, event.height - 2),
    });
  }

  invalidate(): void {
    this.signature = "";
    this.list?.invalidate();
    this.pane?.invalidate();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    this.pane?.dispose();
    this.source.view(null);
  }
}
