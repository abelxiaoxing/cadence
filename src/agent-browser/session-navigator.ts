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
  VIEWPORT_HEIGHT_PCT,
} from "./transcript-pane.ts";

interface TabHitbox {
  startX: number;
  endX: number;
  target: "main" | string;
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
      Math.min(
        10,
        Math.floor((this.tui.terminal.rows * VIEWPORT_HEIGHT_PCT) / 100) - 3,
      ),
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

  private renderCadenceTabBar(width: number): string[] {
    const th = this.theme;
    this.tabHitboxes = [];
    const mainRaw = " ◀ Main ";
    const mainWidth = visibleWidth(mainRaw);
    const boxedMainWidth = mainWidth + 2;
    const parts: string[] = [];
    let cursor = 0;

    if (cursor + boxedMainWidth <= width) {
      parts.push(th.fg("muted", `[${mainRaw}]`));
      this.tabHitboxes.push({
        startX: cursor,
        endX: cursor + boxedMainWidth,
        target: "main",
      });
      cursor += boxedMainWidth + 1;
    }

    const activeId = this.viewing ?? this.selected;
    const activeIndex = Math.max(
      0,
      this.entries.findIndex((entry) => entry.id === activeId),
    );
    // Keep the active subagent tab visible by starting at or before it.
    let startIndex = 0;
    const renderPill = (entry: NavigationEntry, active: boolean) => {
      const name = entry.card?.name ?? entry.heading.name;
      const shortName = truncateToWidth(
        name,
        Math.max(8, Math.min(18, width - 16)),
        "…",
      );
      const meta = entry.card?.elapsed
        ? ` ${entry.card.elapsed}${entry.card.toolCount !== undefined ? `/${entry.card.toolCount}⚙` : ""}`
        : "";
      const marker = active ? "👁 " : "● ";
      const raw = ` ${marker}${shortName}${meta} `;
      const boxed = `[${raw}]`;
      const painted = active
        ? th.bold(th.fg("warning", boxed))
        : th.fg("muted", boxed);
      return { painted, width: visibleWidth(boxed) };
    };

    const allPills = this.entries.map((entry) => ({
      id: entry.id,
      ...renderPill(entry, entry.id === activeId),
    }));
    while (startIndex < activeIndex) {
      let needed = cursor;
      for (let i = startIndex; i <= activeIndex; i++)
        needed += allPills[i].width + 1;
      if (needed <= width) break;
      startIndex++;
    }

    let overflow = false;
    for (let i = startIndex; i < allPills.length; i++) {
      const pill = allPills[i];
      const reserveMore = i < allPills.length - 1 ? 2 : 0;
      if (cursor + pill.width + reserveMore > width) {
        overflow = true;
        break;
      }
      parts.push(pill.painted);
      this.tabHitboxes.push({
        startX: cursor,
        endX: cursor + pill.width,
        target: pill.id,
      });
      cursor += pill.width + 1;
    }
    if (overflow && cursor + 1 <= width) parts.push(th.fg("dim", ">"));

    const tabLine = truncateToWidth(parts.join(" "), width);
    const hintLine = truncateToWidth(
      th.fg("dim", "←/→ Tab switch agent · ↑↓ scroll · Esc back to main"),
      width,
    );
    return [tabLine, hintLine];
  }

  render(width: number): string[] {
    this.refresh();
    if (this.cadenceMode) {
      if (width < 6) return [truncateToWidth("Agents", width)];
      if (!this.pane) {
        this.tabBarY = 1;
        return [
          truncateToWidth(
            this.theme.fg("dim", "No agents running in this session"),
            width,
          ),
          ...this.renderCadenceTabBar(width),
        ];
      }
      let paneLines: string[];
      try {
        paneLines = this.pane.render(width);
      } catch {
        paneLines = [
          truncateToWidth(
            "Transcript could not be rendered · Esc returns to main",
            width,
          ),
        ];
      }
      const tabLines = this.renderCadenceTabBar(width);
      const maxTotal = Math.max(
        tabLines.length + 1,
        Math.floor((this.tui.terminal.rows * VIEWPORT_HEIGHT_PCT) / 100),
      );
      const paneBudget = Math.max(1, maxTotal - tabLines.length);
      if (paneLines.length > paneBudget) {
        // Preserve header (first line) and footer rule (last line) when trimming.
        if (paneBudget >= 3) {
          paneLines = [
            paneLines[0],
            ...paneLines.slice(1, paneBudget - 1),
            paneLines[paneLines.length - 1],
          ];
        } else {
          paneLines = paneLines.slice(0, paneBudget);
        }
      }
      this.tabBarY = paneLines.length;
      return [...paneLines, ...tabLines];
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
          if (hit.target === "main") {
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
