/* Direct adaptation of the WHOLE pi-web-ui plugins/run-trace/client/entry.mjs
 * @ e8bab487af208bc9a1ab60a821652323f598127f. MIT (c) 2026 xing-shuyin.
 * Cadence: finite read bridge, local pinned vendor only, paged committed facts,
 * explicit ordinal visualization (NOT wall/native timing), no clear or plugin runtime. */
import "./timeline.css";
import { ensureVisStylesheet } from "./vis-style";

export interface TimelineSegment {
  key: string;
  lane: "input" | "model" | "tools";
  group: string;
  groupLabel: string;
  kind: string;
  title: string;
  summary: string;
  source: string;
  status: string;
  clock: string;
  t: number;
  end: number;
  dur?: number;
  meta?: { tool?: string; toolCallId?: string };
}

export interface TimelineScope {
  id: string;
  title: string;
  isStreaming: false;
  segCount: number;
}

export type TimelineData =
  | { kind: "state"; conversations: TimelineScope[]; activeId: string }
  | { kind: "segs"; convId: string; segs: TimelineSegment[]; reset: true }
  | {
      kind: "seg_detail";
      convId: string;
      key: string;
      detail: string;
      seg: TimelineSegment;
      analysis: { position: string };
    };

export interface TimelineReadBridge {
  lang: "en" | "zh";
  readState(): void;
  readSegments(id: string): void;
  readSegment(id: string, key: string): void;
  openDetail(id: string, key: string): void;
  searchHistory(): void;
  onData(receive: (data: TimelineData) => void): () => void;
}

type Lane = TimelineSegment["lane"];
type DetailTab = "overview" | "preview" | "raw" | "source";

interface VisItem {
  id: string;
  group: string;
  start: Date;
  end: Date;
  type: "range";
  content: string;
  className: string;
}

interface VisDataSet {
  get(id: string): { end?: Date | number } | null;
  clear(): void;
  add(items: VisItem[]): void;
  update(items: { id: string; end: Date }[]): void;
}

interface VisTimelineInstance {
  on(event: string, listener: (props: Record<string, unknown>) => void): void;
  fit(options?: { animation?: boolean }): void;
  redraw(): void;
  setGroups(groups: { id: string; content: string }[]): void;
  moveTo(time: number | Date, options?: { animation?: boolean }): void;
  setSelection(ids: string[]): void;
  getWindow?(): { start: Date | number; end: Date | number };
  destroy(): void;
}

interface VisApi {
  Timeline: new (
    container: HTMLElement,
    items: VisDataSet,
    groups: { id: string; content: string }[],
    options: Record<string, unknown>,
  ) => VisTimelineInstance;
  DataSet: new (items: VisItem[]) => VisDataSet;
}

interface CachedDetail {
  detail: string;
  seg: TimelineSegment;
  analysis?: { position?: string };
}

interface ReplayTrack {
  segs: { seg: TimelineSegment; p0: number; p1: number }[];
  totalLen: number;
}

/**
 * run-trace 客户端视图 v2 —— 类 harness 轨迹分析。
 *
 * 顶部横向泳道时间轴（输入/模型/工具）看全貌，
 * 左列分段列表定位，右列详情做分析（概述/预览/原始内容/来源），
 * 而不只是把对话内容再看一遍。
 *
 * 约定：ESM 默认导出 { mount(container, ctx) → cleanup? }，纯 DOM 无依赖。
 */

const I18N = {
  zh: {
    title: "已记录顺序（非时间轴测量）",
    live: "已提交页面——非真实时间",
    current: "当前",
    search: "筛选已加载事件…",
    fit: "⤢ 适应",
    follow: "◎ 跟随",
    zoomHint: "滚轮缩放 · 拖拽平移 · 点击色块看分析",
    replay: "可视回放",
    exitReplay: "退出回放",
    play: "播放",
    pause: "暂停",
    speed: "速度",

    empty: "无已记录范围",
    emptyHint: "选择已记录事件。更多历史可通过分页控件读取。",
    selectHint: "点击时间轴色块或左侧分段查看分析。",
    loading: "加载中…",
    noMatch: "没有匹配的分段（检查搜索/筛选）。",
    copy: "复制",
    copied: "已复制",
    lanes: { input: "输入", model: "模型", tools: "工具" },
    filters: { input: "所有者/上下文", model: "消息", tools: "工具" },
    searchAll: "搜索保留历史",
    vendorFailed:
      "本地时间线组件不可用——仅显示降级的序号预览。保留的列表与详情仍可访问。",
    vendorLoading: "正在加载本地时间线组件…",
    axisDegraded: "降级：本地组件不可用，仅序号预览",
    axisOrdinal: "序号预览——非真实/原生时间",
    replayPosition: "可视回放位置",
    recordedClock: "记录时钟",
    nativeElapsed: "原生检查耗时（其他情况不可用）",
    rawNote: "已记录的事件元数据；长字段单独分页。",
    inspectFields: "查看保留字段",
    chars: "字",
    pageEvent: "页内事件",
    tabs: {
      overview: "概述",
      preview: "预览",
      raw: "原始内容",
      source: "来源",
    },
    status: { done: "已完成", running: "执行中", error: "失败" },
    f: {
      source: "来源",
      status: "状态",
      dur: "时长",
      len: "长度",
      pos: "位置",
      segs: "分段",
      msgKey: "消息",
      toolCall: "调用",
      conv: "对话",
      time: "时间",
    },
  },
  en: {
    title: "Recorded sequence",
    live: "committed page — not wall time",
    current: "active",
    search: "Filter loaded events…",
    fit: "⤢ Fit",
    follow: "◎ Follow",
    zoomHint: "wheel zoom · drag pan · click a block for analysis",
    replay: "Visual replay",
    exitReplay: "Exit replay",
    play: "Play",
    pause: "Pause",
    speed: "Speed",

    empty: "No recorded scope",
    emptyHint:
      "Select recorded events. More history remains available through the page controls.",
    selectHint: "Click a ruler block or a left segment for analysis.",
    loading: "Loading…",
    noMatch: "No matching segments (check search/filters).",
    copy: "Copy",
    copied: "Copied",
    lanes: { input: "Input", model: "Model", tools: "Tools" },
    filters: { input: "Owner/context", model: "Messages", tools: "Tools" },
    searchAll: "Search retained history",
    vendorFailed:
      "Local timeline vendor unavailable — degraded ordinal preview only. Retained list/details remain available.",
    vendorLoading: "Loading local timeline vendor…",
    axisDegraded: "Degraded: local vendor unavailable; ordinal preview only",
    axisOrdinal: "Ordinal preview — not wall/native time",
    replayPosition: "Visual replay position",
    recordedClock: "Recorded clock",
    nativeElapsed: "Native check elapsed (otherwise unavailable)",
    rawNote: "Recorded event metadata; long fields are independently paged.",
    inspectFields: "Inspect retained fields",
    chars: "chars",
    pageEvent: "page event",
    tabs: {
      overview: "Overview",
      preview: "Preview",
      raw: "Raw",
      source: "Source",
    },
    status: { done: "Done", running: "Running", error: "Failed" },
    f: {
      source: "Source",
      status: "Status",
      dur: "Duration",
      len: "Length",
      pos: "Position",
      segs: "Segments",
      msgKey: "Message",
      toolCall: "Call",
      conv: "Conversation",
      time: "Time",
    },
  },
} as const;

type Copy = (typeof I18N)["en"] | (typeof I18N)["zh"];

const HTML_ESCAPE: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => HTML_ESCAPE[c] ?? c);
}
function fmtClock(t: number, L: Copy): string {
  return `${L.pageEvent} ${Math.floor(t / 1000) + 1}`;
}
function fmtDur(ms: number | undefined | null): string {
  if (ms === undefined || ms === null) return "—";
  const s = Math.max(0, ms) / 1000;
  if (s < 1) return `${Math.round(ms)}ms`;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
}
function chipFor(seg: TimelineSegment, lang: "en" | "zh"): string {
  if (seg.kind === "user") return lang === "zh" ? "用户" : "user";
  if (seg.kind === "thinking") return lang === "zh" ? "思考" : "think";
  if (seg.kind === "text") return lang === "zh" ? "回答" : "text";
  if (seg.kind === "file") return lang === "zh" ? "文件" : "file";
  if (seg.kind === "system") return lang === "zh" ? "系统" : "sys";
  if (seg.kind === "result") return lang === "zh" ? "结果" : "done";
  if (seg.kind === "tool") return (seg.meta?.tool ?? "tool").slice(0, 10);
  return seg.kind;
}

/* 工具配色：常用工具固定色（读=青、写=琥珀、bash=紫），其余按名哈希进调色板——同一工具永远同色。
 * 色板本身是 optical-tokens.css 里的 --tl-* light-dark() token：两套方案恒同色相，仅按方案调明度/alpha。 */
const TOOL_PALETTE = [
  "rtr-tc-0",
  "rtr-tc-1",
  "rtr-tc-2",
  "rtr-tc-3",
  "rtr-tc-4",
  "rtr-tc-5",
  "rtr-tc-6",
  "rtr-tc-7",
  "rtr-tc-8",
  "rtr-tc-9",
];
const TOOL_FIXED: Record<string, string> = {
  read: "rtr-tc-read",
  get: "rtr-tc-read",
  list: "rtr-tc-read",
  glob: "rtr-tc-read",
  grep: "rtr-tc-read",
  search: "rtr-tc-read",
  fetch: "rtr-tc-read",
  cat: "rtr-tc-read",
  show: "rtr-tc-read",
  query: "rtr-tc-read",
  edit: "rtr-tc-write",
  write: "rtr-tc-write",
  patch: "rtr-tc-write",
  apply: "rtr-tc-write",
  create: "rtr-tc-write",
  save: "rtr-tc-write",
  move: "rtr-tc-write",
  rename: "rtr-tc-write",
  bash: "rtr-tc-bash",
};
function toolClass(name: string | undefined | null): string {
  const n = String(name ?? "tool");
  if (Object.hasOwn(TOOL_FIXED, n)) return `rtr-tc ${TOOL_FIXED[n]}`;
  let h = 0;
  for (let i = 0; i < n.length; i++) h = ((h << 5) - h + n.charCodeAt(i)) | 0;
  return `rtr-tc ${TOOL_PALETTE[Math.abs(h) % TOOL_PALETTE.length]}`;
}

/* 模型泳道内部分色：思考=浅天蓝，回答=正蓝（失败仍标红优先）。 */
const MODEL_CLASSES: Record<"thinking" | "text", string> = {
  thinking: "rtr-tc rtr-tc-thinking",
  text: "rtr-tc rtr-tc-text",
};
function laneClass(seg: TimelineSegment): string | null {
  if (seg.status === "error") return null; // st-error keeps the shared --red
  if (seg.lane === "tools")
    return toolClass(seg.meta?.tool ?? (seg.kind === "file" ? "file" : "tool"));
  if (seg.lane === "model" && (seg.kind === "thinking" || seg.kind === "text"))
    return MODEL_CLASSES[seg.kind];
  return null;
}

const timeline = {
  mount(container: HTMLElement, ctx: TimelineReadBridge): () => void {
    // The WebUI's chosen language; switching it mounts a fresh view.
    const lang: "en" | "zh" = ctx.lang === "zh" ? "zh" : "en";
    let disposed = false;
    const t = (): Copy => I18N[lang];
    let convs: TimelineScope[] = [];
    let activeId: string | null = null;
    let lastActiveId: string | null = null; // 上次见到的服务端 active：只在它变化时跟随，避免看历史时被拽走
    let selectedConvId: string | null = null;
    const segsCache = new Map<string, TimelineSegment[]>(); // convId → light segs
    const detailCache = new Map<string, CachedDetail>(); // `${convId}\n${key}` → { detail, seg, analysis }
    const pendingSeg = new Set<string>();
    const fallbackSegs = new WeakMap<Element, TimelineSegment[]>();
    let selectedKey: string | null = null;
    let pendingScroll: string | null = null; // selectSeg(scroll:true) 置位，下一帧渲染后把对应行滚进视野
    let detailTab: DetailTab = "overview";
    let search = "";
    const filters: Record<Lane, boolean> = {
      input: true,
      model: true,
      tools: true,
    };
    const replay = {
      on: false,
      idx: 0,
      playing: false,
      speed: 1,
      raf: 0,
      basePos: 0,
      baseClock: 0,
    };
    let raf = 0;
    // vis-timeline 专业时间轴状态（懒加载 vendor，失败回退手写 div）
    let visApi: VisApi | null = null;
    let visPromise: Promise<VisApi | null> | null = null;
    let tl: VisTimelineInstance | null = null;
    let tlItems: VisDataSet | null = null;
    let tlDomEl: HTMLDivElement | null = null;
    let tlConv: string | null = null;
    let vendorFailed = false;
    let redrawRaf = 0;
    let copyTimer: ReturnType<typeof setTimeout> | undefined;
    let followEnabled = true;
    let suppressSelect = false;
    let tlRO: ResizeObserver | null = null;
    let roTimer: ReturnType<typeof setTimeout> | undefined;

    function ensureVis(): void {
      if (!visPromise) {
        visPromise = (async (): Promise<VisApi | null> => {
          try {
            const [mod] = await Promise.all([
              import("vis-timeline/standalone") as Promise<unknown>,
              ensureVisStylesheet(),
            ]);
            const vis = mod as VisApi;
            return { Timeline: vis.Timeline, DataSet: vis.DataSet };
          } catch {
            vendorFailed = true;
            return null;
          }
        })();
        visPromise.then((api) => {
          if (disposed) return;
          visApi = api;
          scheduleRender(false);
        });
      }
    }

    function tlDom(): HTMLDivElement {
      if (!tlDomEl) {
        tlDomEl = document.createElement("div");
        tlDomEl.className = "rtr-vis";
      }
      return tlDomEl;
    }

    function destroyTl(): void {
      hideTip();

      try {
        tl?.destroy();
      } catch {}
      tl = null;
      tlItems = null;
      tlConv = null;
    }

    container.innerHTML = `
<div class="rtr">

	<div class="rtr-hd">
		<h2>🧭 <span class="t-title"></span></h2>
		<span class="rtr-live"></span>
		<span class="sp"></span>
		<input type="search" class="q" />
		<button class="rtr-btn act-replay"></button>
		<button class="rtr-btn act-search-all">${esc(t().searchAll)}</button>
        <button class="rtr-btn on" data-lane="input" aria-pressed="true">${esc(t().filters.input)}</button>
        <button class="rtr-btn on" data-lane="model" aria-pressed="true">${esc(t().filters.model)}</button>
        <button class="rtr-btn on" data-lane="tools" aria-pressed="true">${esc(t().filters.tools)}</button>
	</div>
	<div class="rtr-convs"></div>
	<div class="rtr-ruler"><div class="rtr-rulerbar"><span class="hint"></span><span class="sp"></span><button class="rtr-btn act-follow"></button><button class="rtr-btn act-fit"></button></div><div class="rtr-legend"></div><div class="rtr-tlbody"></div></div>
	<div class="rtr-replaybar" hidden></div>
	<div class="rtr-bd">
		<div class="rtr-list"></div>
		<div class="rtr-detail"></div>
	</div>
</div>`;

    const requireEl = <T extends HTMLElement>(selector: string): T => {
      const el = container.querySelector<T>(selector);
      if (!el) throw new Error(`Missing timeline element: ${selector}`);
      return el;
    };
    const hdTitle = requireEl<HTMLElement>(".t-title");
    const hdLive = requireEl<HTMLElement>(".rtr-live");
    const qEl = requireEl<HTMLInputElement>(".q");
    const replayBtn = requireEl<HTMLButtonElement>(".act-replay");
    const searchAllBtn = requireEl<HTMLButtonElement>(".act-search-all");
    const convsEl = requireEl<HTMLElement>(".rtr-convs");
    const rulerEl = requireEl<HTMLElement>(".rtr-ruler");
    const replayBar = requireEl<HTMLElement>(".rtr-replaybar");
    const listEl = requireEl<HTMLElement>(".rtr-list");
    const detailEl = requireEl<HTMLElement>(".rtr-detail");

    function applyLang(): void {
      const L = t();
      hdTitle.textContent = L.title;
      hdLive.textContent = `● ${L.live}`;
      qEl.placeholder = L.search;
      qEl.setAttribute("aria-label", L.search);
      replayBtn.textContent = replay.on ? `⏹ ${L.exitReplay}` : `▶ ${L.replay}`;
      replayBtn.classList.toggle("on", replay.on);
    }

    function convOf(id: string): TimelineScope | undefined {
      return convs.find((c) => c.id === id);
    }
    function allSegs(): TimelineSegment[] {
      return segsCache.get(selectedConvId ?? "") ?? [];
    }
    function visibleSegs(): TimelineSegment[] {
      const q = search.trim().toLowerCase();
      return allSegs().filter((s) => {
        if (!filters[s.lane]) return false;
        if (
          q &&
          !`${s.title}\n${s.summary}\n${s.source}\n${s.meta?.tool ?? ""}`
            .toLowerCase()
            .includes(q)
        )
          return false;
        return true;
      });
    }

    function renderConvs(): void {
      const L = t();
      if (!convs.length) {
        convsEl.innerHTML = `<span style="opacity:.55;font-size:12px">${esc(L.emptyHint)}</span>`;
        return;
      }
      convsEl.innerHTML = convs
        .map(
          (c) =>
            `<button class="rtr-conv${c.id === selectedConvId ? " sel" : ""}" data-id="${esc(c.id)}">${c.id === activeId ? `<span class="cur">●</span> ` : ""}${esc(c.title || L.empty)}${c.isStreaming ? " ⏳" : ""}</button>`,
        )
        .join("");
    }

    function renderRuler(): void {
      const L = t();
      const hintEl = rulerEl.querySelector(".hint");
      const fitBtn = rulerEl.querySelector(".act-fit");
      const followBtn = rulerEl.querySelector(".act-follow");
      if (hintEl)
        hintEl.textContent = vendorFailed
          ? L.vendorFailed
          : !visApi
            ? L.vendorLoading
            : L.zoomHint;
      if (fitBtn) fitBtn.textContent = L.fit;
      if (followBtn) {
        followBtn.textContent = L.follow;
        followBtn.classList.toggle("on", followEnabled);
      }
      const body = rulerEl.querySelector<HTMLElement>(".rtr-tlbody");
      const all = visibleSegs();
      ensureVis(); // 后台加载专业时间轴，备好后自动重渲
      // 容器不可见（宽高为 0，如视图切出/面板折叠）时不建轴——vis 会量到 0 高画瘪；
      // 先画手写占位，显现后由 ResizeObserver 触发重建，自愈。
      const sized = !!body && body.clientWidth > 0 && body.clientHeight > 0;
      if (!visApi || !selectedConvId || !all.length || !sized) {
        if (tl) destroyTl();
        if (body) renderRulerFallback(body, all);
        return;
      }
      if (body && body.firstChild !== tlDom()) {
        body.innerHTML = "";
        body.appendChild(tlDom());
      }
      const groups = [
        ...new Map(
          all.map((s) => [
            s.group,
            { id: s.group, content: esc(s.groupLabel) },
          ]),
        ).values(),
      ];
      if (!tl || tlConv !== selectedConvId) {
        destroyTl();
        tlItems = new visApi.DataSet(visItems(all));
        tl = new visApi.Timeline(tlDom(), tlItems, groups, {
          stack: true,
          orientation: "top",
          showMajorLabels: false,
          showCurrentTime: false,
          showMinorLabels: false,
          zoomable: true,
          moveable: true,
          selectable: true,
          multiselect: false,
          zoomMin: 10,
          zoomMax: 1000 * 60 * 60 * 24 * 30,
          margin: { item: 3, axis: 6 },
          tooltip: { followMouse: true, overflowMethod: "cap" },
          height: "100%",
        });
        tl.on("select", (props) => {
          if (suppressSelect) return;
          const items = Array.isArray(props.items) ? props.items : [];
          const id = items[0];
          if (id === undefined) {
            // 点空白处：取消选中，回整对话分析。
            if (selectedKey) {
              selectedKey = null;
              scheduleRender(false);
            }
            return;
          }
          selectSeg(String(id), { scroll: true });
        });
        tl.on("rangechange", (props) => {
          // 缩放/平移进行中：按新窗口实时换算保底宽（rAF 节流），块始终贴合刻度。
          scheduleEpsSync();
          if (!props?.byUser) return;
          followEnabled = false;
          rulerEl.querySelector(".act-follow")?.classList.remove("on");
        });
        tl.on("rangechanged", () => {
          hideTip();
          scheduleEpsSync();
          if (replay.on) refreshPlayhead(false);
        });
        tl.on("itemover", (props) => {
          if (props.item !== undefined && props.event)
            showTip(
              String(props.item),
              props.event as { clientX?: number; clientY?: number },
            );
        });
        tl.on("itemout", () => hideTip());
        tlConv = selectedConvId;
        followEnabled = true;
        try {
          tl.fit({ animation: false });
        } catch {}
        scheduleEpsSync();
        // 建轴瞬间若布局还在抖动（如刚显现），下一帧重排一次兜底。
        redrawRaf = requestAnimationFrame(() => {
          try {
            if (!disposed && tl && tlConv === selectedConvId) tl.redraw();
          } catch {}
        });
      } else {
        try {
          tl.setGroups(groups);
          tlItems?.clear();
          tlItems?.add(visItems(all));
        } catch {}
        // 用户手动看历史（跟随关）时不碰窗口——毫秒级缩放也不会被拽回。
        if (followEnabled && !replay.on) {
          const last = all.at(-1);
          if (last) tl.moveTo(last.t, { animation: false });
        }
      }
      try {
        suppressSelect = true;
        tl.setSelection(selectedKey ? [selectedKey] : []);
      } catch {
      } finally {
        suppressSelect = false;
      }
    }

    /** 即时浮层（itemover 当帧展示，无原生 title 的延迟；离开/缩放即藏）。 */
    function showTip(
      key: string,
      ev: { clientX?: number; clientY?: number },
    ): void {
      const s = allSegs().find((x) => x.key === key);
      if (!s) return;
      let tip = container.querySelector<HTMLDivElement>(".rtr-tip");
      if (!tip) {
        tip = document.createElement("div");
        tip.className = "rtr-tip";
        container.appendChild(tip);
      }
      tip.innerHTML = `<div class="tt">${esc(s.title)}</div><div class="tm">${esc(s.source ?? "")}</div><div class="tm">${esc(fmtClock(s.t, t()))}${s.dur !== undefined ? ` · ${esc(fmtDur(s.dur))}` : ""}${s.end > s.t ? ` → ${esc(fmtClock(s.end, t()))}` : ""}</div>`;
      tip.style.display = "block";
      const r = container.getBoundingClientRect();
      const x = Math.min(
        Math.max(8, (ev.clientX ?? 0) - r.left + 14),
        Math.max(8, r.width - 330),
      );
      const y = Math.min(
        Math.max(8, (ev.clientY ?? 0) - r.top + 16),
        Math.max(8, r.height - 90),
      );
      tip.style.left = `${x}px`;
      tip.style.top = `${y}px`;
    }

    function hideTip(): void {
      container.querySelector(".rtr-tip")?.remove();
    }

    /* Ordinal display geometry only; no execution timing inference. */
    const MIN_SLIVER_PX = 2;

    function spanMs(all: readonly TimelineSegment[]): number {
      if (!all.length) return 1;
      let min = Infinity;
      let max = -Infinity;
      for (const s of all) {
        if (s.t < min) min = s.t;
        const e = Math.max(s.end ?? s.t, s.t);
        if (e > max) max = e;
      }
      return Math.max(1, max - min);
    }

    /** 时间轴实际画条目的区域宽度（px）：扣除左侧泳道标签列。 */
    function tlDrawWidth(): number {
      try {
        const w = tlDom().clientWidth || 800;
        const lab = tlDom().querySelector(".vis-labelset");
        return Math.max(50, w - (lab ? lab.getBoundingClientRect().width : 0));
      } catch {
        return 800;
      }
    }

    /** 当前缩放窗口下 MIN_SLIVER_PX 像素对应的毫秒数（0 = 窗口未知，调用方兜底）。 */
    function currentEps(): number {
      try {
        if (!tl) return 0;
        const w = tl.getWindow?.();
        if (!w) return 0;
        const a = w.start instanceof Date ? w.start.getTime() : Number(w.start);
        const b = w.end instanceof Date ? w.end.getTime() : Number(w.end);
        const span = Math.max(1, (b || 0) - (a || 0));
        return (span * MIN_SLIVER_PX) / tlDrawWidth();
      } catch {
        return 0;
      }
    }

    /* Ordinal display geometry only; no execution timing inference. */
    function syncDisplayEnds(): void {
      try {
        if (!tlItems || !tl) return;
        const eps = currentEps();

        // 抖动阀值：小于 0.25px 的差异不值得触发一次 vis 重绘（逐帧调用时能省下大量重排）。
        const thr = Math.max(0.5, eps / 8);
        const upd: { id: string; end: Date }[] = [];
        for (const s of visibleSegs()) {
          const startMs = s.t;
          const realEnd = Math.max(s.end ?? startMs, startMs);
          const want = Math.max(realEnd, startMs + eps);
          const cur = tlItems.get(s.key)?.end;
          const curMs =
            cur instanceof Date ? cur.getTime() : Number(cur ?? realEnd);
          if (Math.abs(curMs - want) > thr)
            upd.push({ id: s.key, end: new Date(want) });
        }
        if (upd.length) tlItems.update(upd);
      } catch {
        /* 缩放中间态兜底 */
      }
    }

    let epsRaf = 0;
    function scheduleEpsSync(): void {
      if (epsRaf) return;
      epsRaf = requestAnimationFrame(() => {
        epsRaf = 0;
        syncDisplayEnds();
      });
    }

    /* Ordinal display geometry only; no execution timing inference. */
    function visItems(all: readonly TimelineSegment[]): VisItem[] {
      const eps = currentEps() || Math.max(1, spanMs(all) * 0.0001);

      return all.map((s) => {
        const startMs = s.t;
        const realEnd = Math.max(s.end ?? startMs, startMs);
        // Minimum visible ordinal sliver, never an inferred running duration.
        const endMs = Math.max(realEnd, startMs + eps);
        const err = s.status === "error";
        const cls = `lane-${s.lane}${err ? " st-error" : ""}${s.status === "running" ? " st-running" : ""}`;
        // 按泳道/类型着色（失败仍标红）；swatch 类覆盖泳道底色。
        const tc = laneClass(s);
        return {
          id: s.key,
          group: s.group,
          start: new Date(startMs),
          end: new Date(endMs),
          type: "range",
          content: "",
          className: tc ? `${cls} ${tc}` : cls,
        };
      });
    }

    /** Explicit degraded ordinal view while the local vendor is unavailable; no CDN. */
    function renderRulerFallback(
      body: HTMLElement,
      all: TimelineSegment[],
    ): void {
      const L = t();
      const lanes: readonly Lane[] = ["input", "model", "tools"];
      if (tl) destroyTl();
      if (!selectedConvId || !all.length) {
        body.innerHTML = lanes
          .map(
            (ln) =>
              `<div class="rtr-lane"><span class="ln">${esc(L.lanes[ln])}</span><div class="rtr-track"></div></div>`,
          )
          .join("");
        fallbackSegs.delete(body);
        return;
      }
      const minT = Math.min(...all.map((s) => s.t));
      const maxT = Math.max(...all.map((s) => Math.max(s.end ?? s.t, s.t)));
      const span = Math.max(1, maxT - minT);
      const total = vendorFailed ? L.axisDegraded : L.axisOrdinal;
      // 手写轴同样像素级保底（≈MIN_SLIVER_PX 随容器宽度换算），不歪曲刻度。
      const pxW = body.clientWidth;
      const minSpanMs = pxW > 0 ? span * (MIN_SLIVER_PX / pxW) : 0;
      body.innerHTML = `
<div class="rtr-axis"><span>${esc(fmtClock(minT, L))}</span><span>${esc(total)}</span><span>${esc(fmtClock(maxT, L))}</span></div>
${lanes
  .map((ln) => {
    const blocks = all
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.lane === ln);
    return `<div class="rtr-lane"><span class="ln">${esc(L.lanes[ln])}</span><div class="rtr-track">${blocks
      .map(({ s, i }) => {
        const left = ((s.t - minT) / span) * 100;
        const realEnd = Math.max(s.end ?? s.t, s.t);
        const end = Math.max(realEnd, s.t + minSpanMs);
        const width = ((end - s.t) / span) * 100;
        const tc = laneClass(s);
        return `<span class="rtr-blk lane-${ln}${s.status === "error" ? " st-error" : ""}${s.status === "running" ? " st-running" : ""}${s.key === selectedKey ? " sel" : ""}${tc ? ` ${tc}` : ""}" data-i="${i}" title="${esc(s.title)}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%"></span>`;
      })
      .join("")}</div></div>`;
  })
  .join("")}`;
      fallbackSegs.set(body, all);
    }

    function renderList(): void {
      const L = t();
      const all = visibleSegs();
      if (!selectedConvId) {
        listEl.innerHTML = `<div class="rtr-empty">${esc(L.selectHint)}</div>`;
        return;
      }
      if (!all.length) {
        listEl.innerHTML = `<div class="rtr-empty">${esc(allSegs().length ? L.noMatch : L.emptyHint)}</div>`;
        return;
      }
      const shown = replay.on ? all.slice(0, replay.idx + 1) : all;
      listEl.innerHTML = shown
        .map((s) => {
          const tc =
            s.status === "error"
              ? null
              : s.kind === "tool"
                ? toolClass(s.meta?.tool ?? "tool")
                : s.kind === "thinking" || s.kind === "text"
                  ? MODEL_CLASSES[s.kind]
                  : null;
          return `<button class="rtr-row${s.key === selectedKey ? " sel" : ""}${s.status === "error" ? " err" : ""}" data-key="${esc(s.key)}">
<span class="rtr-chip${tc ? ` ${tc}` : ""}">${esc(chipFor(s, lang))}</span>
<span class="tt">${esc(s.title)}</span>
<time>${esc(fmtClock(s.t, L))}${s.dur !== undefined ? ` · ${esc(fmtDur(s.dur))}` : ""}</time>
</button>`;
        })
        .join("");
      renderReplayBar(all);
    }

    /** 工具图例：当前视图出现的工具 × 颜色（与时间轴色块同色）。 */
    function renderLegend(): void {
      const el = rulerEl.querySelector<HTMLElement>(".rtr-legend");
      if (!el) return;
      const vis = visibleSegs();
      const seen = new Map<string, string>();
      if (vis.some((s) => s.kind === "thinking"))
        seen.set(lang === "zh" ? "思考" : "think", MODEL_CLASSES.thinking);
      if (vis.some((s) => s.kind === "text"))
        seen.set(lang === "zh" ? "回答" : "text", MODEL_CLASSES.text);
      for (const s of vis) {
        if (s.lane !== "tools" || s.status === "error") continue;
        const name = s.meta?.tool ?? (s.kind === "file" ? "file" : null);
        if (!name || seen.has(name)) continue;
        seen.set(name, toolClass(name));
      }
      el.innerHTML = [...seen.entries()]
        .map(
          ([n, c]) =>
            `<span class="lg-item"><i class="${c}"></i>${esc(n)}</span>`,
        )
        .join("");
      el.style.display = seen.size ? "" : "none";
    }

    function renderReplayBar(all: readonly TimelineSegment[]): void {
      const L = t();
      if (!replay.on || !all.length) {
        replayBar.hidden = true;
        replayBar.innerHTML = "";
        return;
      }
      replayBar.hidden = false;
      const maxIdx = Math.max(0, all.length - 1);
      const idx = Math.min(replay.idx, maxIdx);
      replayBar.innerHTML = `
<button class="rtr-btn act-play">${replay.playing ? `⏸ ${esc(L.pause)}` : `▶ ${esc(L.play)}`}</button>
<input type="range" aria-label="${esc(L.replayPosition)}" min="0" max="${maxIdx}" value="${idx}" />
<span>${idx + 1}/${all.length}</span>
<label>${esc(L.speed)} <select class="spd">${[0.5, 1, 2, 4].map((x) => `<option value="${x}"${x === replay.speed ? " selected" : ""}>${x}x</option>`).join("")}</select></label>`;
    }

    function kvRow(k: string, v: string): string {
      return `<dt>${esc(k)}</dt><dd>${v}</dd>`;
    }

    function renderDetail(): void {
      const L = t();
      const F = L.f;
      const c = convOf(selectedConvId ?? "");
      const seg = allSegs().find((s) => s.key === selectedKey) ?? null;
      const cached = seg
        ? detailCache.get(`${selectedConvId}\n${seg.key}`)
        : null;

      if (!seg || !c) {
        detailEl.innerHTML = `<div class="rtr-empty">${esc(c ? L.selectHint : L.emptyHint)}</div>`;
        return;
      }
      // 有选中 → 四 tab
      const tabKeys: readonly DetailTab[] = [
        "overview",
        "preview",
        "raw",
        "source",
      ];
      const tabs = tabKeys
        .map(
          (k) =>
            `<button class="rtr-dtab${detailTab === k ? " on" : ""}" data-tab="${k}">${esc(L.tabs[k])}</button>`,
        )
        .join("");
      let body = "";
      if (!cached) {
        body = `<div class="rtr-empty"><span class="rtr-spin">⏳</span> ${esc(L.loading)}</div>`;
      } else if (detailTab === "overview") {
        const an = cached.analysis ?? {};
        const statusMap: Record<string, string> = L.status;
        const st = statusMap[seg.status] ?? seg.status;
        const metaChars = (seg.meta as { chars?: number } | undefined)?.chars;
        body = `<dl class="rtr-kv">
${kvRow(L.recordedClock, esc(seg.clock))}${kvRow(F.source, esc(seg.source ?? "—"))}${kvRow(F.status, esc(st))}${kvRow(L.nativeElapsed, esc(fmtDur(seg.dur)))}
${kvRow(F.len, esc(`${metaChars ?? (cached.detail ?? "").length} ${L.chars}`))}${kvRow(F.pos, esc(an.position ?? "—"))}
</dl>`;
        body += `<div class="rtr-sec">${esc(L.tabs.preview)}</div><pre>${esc((cached.detail ?? "").slice(0, 800))}</pre>`;
      } else if (detailTab === "preview") {
        body = `<pre>${esc((cached.detail ?? "").slice(0, 2000))}</pre>`;
      } else if (detailTab === "raw") {
        body = `<pre>${esc(cached.detail ?? "")}</pre><p>${esc(L.rawNote)}</p><button class="rtr-btn act-open-detail">${esc(L.inspectFields)}</button><button class="rtr-btn act-copy">📋 ${esc(L.copy)}</button>`;
      } else {
        body = `<dl class="rtr-kv">
${kvRow(F.msgKey, esc(seg.key))}${seg.meta?.toolCallId ? kvRow(F.toolCall, esc(seg.meta.toolCallId)) : ""}

${kvRow(F.conv, esc(`${c.title ?? ""} · ${String(c.id).slice(0, 8)}`))}${kvRow(F.time, esc(fmtClock(seg.t, L)))}
</dl>`;
      }
      detailEl.innerHTML = `<h3 style="margin:0 0 8px">${esc(seg.title)}</h3><div class="rtr-dtabs">${tabs}</div>${body}`;
    }

    function scheduleRender(stick = true): void {
      if (disposed || raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const keep =
          stick &&
          !replay.on &&
          listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 80;
        const focused =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        const selector =
          focused && container.contains(focused)
            ? focused.matches(".rtr-row[data-key]") && focused.dataset.key
              ? `.rtr-row[data-key="${CSS.escape(focused.dataset.key)}"]`
              : focused.matches(".rtr-conv[data-id]") && focused.dataset.id
                ? `.rtr-conv[data-id="${CSS.escape(focused.dataset.id)}"]`
                : focused.matches(".rtr-dtab[data-tab]") && focused.dataset.tab
                  ? `.rtr-dtab[data-tab="${CSS.escape(focused.dataset.tab)}"]`
                  : focused.matches(".rtr-replaybar input[type=range]")
                    ? ".rtr-replaybar input[type=range]"
                    : focused.matches(".spd")
                      ? ".spd"
                      : focused.matches(".act-play")
                        ? ".act-play"
                        : null
            : null;
        renderConvs();
        renderRuler();
        renderLegend();
        renderList();
        if (pendingScroll) {
          const k = pendingScroll;
          pendingScroll = null;
          const q =
            typeof CSS !== "undefined" && CSS.escape ? CSS.escape(k) : k;
          const row = listEl.querySelector(`[data-key="${q}"]`);
          if (row) row.scrollIntoView({ block: "nearest" });
        }
        renderDetail();
        // Reused string renderers replace buttons. Restore the exact focused
        // control, not whichever event the replay selected in the meantime.
        if (selector && focused && !focused.isConnected)
          container
            .querySelector<HTMLElement>(selector)
            ?.focus({ preventScroll: true });
        if (keep) listEl.scrollTop = listEl.scrollHeight;
      });
    }

    function selectConv(id: string): void {
      selectedConvId = id;
      selectedKey = null;
      replay.on = false;
      stopPlay();
      followEnabled = true;
      applyLang();
      if (id && !segsCache.has(id)) ctx.readSegments(id);
      scheduleRender(false);
    }

    function selectSeg(
      key: string,
      opts: { force?: boolean; scroll?: boolean } = {},
    ): void {
      hideTip();
      if (key === selectedKey && !opts.force) {
        // 再次点击同一分段：取消选中，回整对话分析。
        selectedKey = null;
        scheduleRender(false);
        return;
      }
      selectedKey = key;
      if (replay.on) {
        const i = visibleSegs().findIndex((s) => s.key === key);
        if (i >= 0) replay.idx = i;
      }
      const ck = `${selectedConvId}\n${key}`;
      if (
        selectedConvId &&
        key &&
        !detailCache.has(ck) &&
        !pendingSeg.has(ck)
      ) {
        pendingSeg.add(ck);
        ctx.readSegment(selectedConvId, key);
      }
      if (opts.scroll) pendingScroll = key;
      scheduleRender();
    }

    // Visualization clock only: one fixed step per recorded fact, never work/idle time.
    const REPLAY_PREFETCH = 12;
    function replayTrack(): ReplayTrack {
      const all = visibleSegs();
      return {
        segs: all.map((seg, i) => ({ seg, p0: i * 1000, p1: (i + 1) * 1000 })),
        totalLen: all.length * 1000,
      };
    }
    function activeIndexAt(track: ReplayTrack, pos: number): number {
      let idx = -1;
      for (let i = 0; i < track.segs.length; i++) {
        if (track.segs[i].p0 <= pos) idx = i;
        else break;
      }
      return idx;
    }
    function ordinalAt(track: ReplayTrack, _pos: number, idx: number): number {
      return track.segs[Math.max(0, idx)]?.seg.t ?? 0;
    }
    function currentPos(track: ReplayTrack): number {
      if (!replay.playing) return replay.basePos;
      return Math.min(
        track.totalLen,
        replay.basePos + (performance.now() - replay.baseClock) * replay.speed,
      );
    }
    /** 播放头竖线：叠加在 vis 时间轴上方，按当前窗口换算 x。 */
    function playheadShow(realMs: number): void {
      try {
        if (!tl) return;
        let el = tlDom().querySelector<HTMLDivElement>(".rtr-playhead");
        if (!el) {
          tlDom().style.position = "relative";
          el = document.createElement("div");
          el.className = "rtr-playhead";
          tlDom().appendChild(el);
        }
        const w = tl.getWindow?.();
        if (!w) return;
        const a = w.start instanceof Date ? w.start.getTime() : Number(w.start);
        const b = w.end instanceof Date ? w.end.getTime() : Number(w.end);
        const span = Math.max(1, (b || 0) - (a || 0));
        const dw = tlDrawWidth();
        const left = (tlDom().clientWidth || dw) - dw; // 左侧标签列宽
        el.style.left = `${left + ((realMs - a) / span) * dw}px`;
        el.style.display = "block";
      } catch {}
    }
    function playheadHide(): void {
      const el = tlDom().querySelector<HTMLElement>(".rtr-playhead");
      if (el) el.style.display = "none";
    }
    /** 播放头越出可视窗口时把窗口跟过去（moveTo 保持缩放、仅平移）。 */
    function ensurePlayheadVisible(realMs: number): void {
      try {
        if (!tl) return;
        const w = tl.getWindow?.();
        if (!w) return;
        const a = w.start instanceof Date ? w.start.getTime() : Number(w.start);
        const b = w.end instanceof Date ? w.end.getTime() : Number(w.end);
        const margin = (b - a) * 0.08;
        if (realMs < a + margin || realMs > b - margin)
          tl.moveTo(realMs, { animation: false });
      } catch {}
    }
    /** 按当前播放位置刷新播放头（follow 时越界自动跟随窗口）。 */
    function refreshPlayhead(follow: boolean): void {
      const tr = replayTrack();
      if (!tr.segs.length) {
        playheadHide();
        return;
      }
      const pos = currentPos(tr);
      const idx = activeIndexAt(tr, pos);
      const rt = ordinalAt(tr, pos, idx);
      playheadShow(rt);
      if (follow) ensurePlayheadVisible(rt);
    }
    function stopPlay(): void {
      if (replay.playing) {
        // 记住暂停点，下次继续从这走
        const tr = replayTrack();
        if (tr.segs.length) replay.basePos = currentPos(tr);
      }
      replay.playing = false;
      if (replay.raf) cancelAnimationFrame(replay.raf);
      replay.raf = 0;
    }
    function startPlay(): void {
      stopPlay();
      const tr = replayTrack();
      if (!tr.segs.length) return;
      replay.basePos = Math.max(0, Math.min(tr.totalLen, replay.basePos));
      replay.baseClock = performance.now();
      replay.playing = true;
      replay.raf = requestAnimationFrame(replayTick);
    }
    function replayTick(): void {
      if (!replay.playing) return;
      const tr = replayTrack();
      if (!tr.segs.length) {
        stopPlay();
        return;
      }
      const pos = currentPos(tr);
      const idx = activeIndexAt(tr, pos);
      if (idx >= 0) {
        replay.idx = idx;
        const key = tr.segs[idx].seg.key;
        if (key !== selectedKey) {
          selectedKey = key;
          pendingScroll = key; // 列表跟随滚动到激活行（推进时底部跟着走）
          scheduleRender();
        }
        // Prefetch only loaded recorded facts for the visualization steps.
        const end = Math.min(tr.segs.length, idx + REPLAY_PREFETCH);
        for (let k = idx; k < end; k++) {
          const kk = tr.segs[k].seg.key;
          const ck = `${selectedConvId}\n${kk}`;
          if (
            selectedConvId &&
            kk &&
            !detailCache.has(ck) &&
            !pendingSeg.has(ck)
          ) {
            pendingSeg.add(ck);
            ctx.readSegment(selectedConvId, kk);
          }
        }
      }
      const rt = ordinalAt(tr, pos, idx);
      playheadShow(rt);
      ensurePlayheadVisible(rt);
      if (pos >= tr.totalLen) {
        // 播完：停在最后一段（播放头保留）。
        stopPlay();
        scheduleRender();
        return;
      }
      replay.raf = requestAnimationFrame(replayTick);
    }

    // ---- 事件 ----
    convsEl.addEventListener("click", (e) => {
      const target = e.target instanceof Element ? e.target : null;
      const b = target?.closest<HTMLElement>("[data-id]");
      if (b?.dataset.id) selectConv(b.dataset.id);
    });
    rulerEl.addEventListener("click", (e) => {
      const target = e.target instanceof Element ? e.target : null;
      const follow = target?.closest(".act-follow");
      if (follow) {
        followEnabled = !followEnabled;
        if (followEnabled) {
          const latest = visibleSegs().at(-1);
          if (latest) tl?.moveTo(latest.t, { animation: false });
        }
        follow.classList.toggle("on", followEnabled);

        return;
      }
      if (target?.closest(".act-fit")) {
        try {
          tl?.fit({ animation: true });

          // 看全部 = 明确要总览，暂停跟随（再点“跟随”回去）。
          followEnabled = false;
          rulerEl.querySelector(".act-follow")?.classList.remove("on");
        } catch {}
        return;
      }
      if (tl) return; // 专业时间轴自己处理 select
      const body = rulerEl.querySelector(".rtr-tlbody");
      const b = target?.closest<HTMLElement>("[data-i]");
      const vis = body ? fallbackSegs.get(body) : undefined;
      if (b && vis) {
        const s = vis[Number(b.dataset.i)];
        if (s) selectSeg(s.key, { scroll: true });
      }
    });
    listEl.addEventListener("click", (e) => {
      const target = e.target instanceof Element ? e.target : null;
      const b = target?.closest<HTMLElement>("[data-key]");
      if (b?.dataset.key) selectSeg(b.dataset.key, { scroll: true });
    });
    detailEl.addEventListener("click", (e) => {
      const target = e.target instanceof Element ? e.target : null;
      const tab = target?.closest<HTMLElement>("[data-tab]");
      if (tab?.dataset.tab) {
        const nextTab = tab.dataset.tab;
        if (
          nextTab === "overview" ||
          nextTab === "preview" ||
          nextTab === "raw" ||
          nextTab === "source"
        ) {
          detailTab = nextTab;
          scheduleRender();
        }
        return;
      }
      if (target?.closest(".act-open-detail")) {
        if (selectedConvId && selectedKey)
          ctx.openDetail(selectedConvId, selectedKey);
        return;
      }
      const copyButton = target?.closest<HTMLElement>(".act-copy");
      if (copyButton) {
        const cached = detailCache.get(`${selectedConvId}\n${selectedKey}`);
        const txt = cached ? `${cached.seg.title}\n${cached.detail}` : "";
        if (txt) {
          navigator.clipboard?.writeText(txt).then(
            () => {
              if (disposed) return;
              copyButton.textContent = `✅ ${t().copied}`;
              copyTimer = setTimeout(scheduleRender, 1200);
            },
            () => {},
          );
        }
      }
    });
    qEl.addEventListener("input", () => {
      search = qEl.value;
      scheduleRender();
    });
    replayBtn.addEventListener("click", () => {
      if (!selectedConvId) return;
      replay.on = !replay.on;
      stopPlay();
      if (replay.on) {
        replay.idx = 0;
        replay.basePos = 0;
        selectedKey = null;
        const tr = replayTrack();
        const first = tr.segs[0];
        if (first) {
          selectedKey = first.seg.key;
          playheadShow(first.seg.t);
          selectSeg(first.seg.key, { force: true });
        }
      } else {
        playheadHide();
        // Exit visual replay and follow the last loaded ordinal again.
        followEnabled = true;
      }
      applyLang();
      scheduleRender(false);
    });
    replayBar.addEventListener("click", (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(".act-play")) {
        if (replay.playing) stopPlay();
        else startPlay();
        scheduleRender();
      }
    });
    replayBar.addEventListener("input", (e) => {
      const target = e.target;
      if (target instanceof HTMLInputElement && target.type === "range") {
        stopPlay();
        const tr = replayTrack();
        const i = Number(target.value);
        replay.idx = i;
        const it = tr.segs[i];
        replay.basePos = it ? it.p0 : 0;
        selectedKey = it ? it.seg.key : null;
        if (it) playheadShow(it.seg.t);
        scheduleRender();
      }
    });
    replayBar.addEventListener("change", (e) => {
      const target = e.target;
      if (target instanceof HTMLSelectElement && target.matches(".spd")) {
        replay.speed = Number(target.value);
        if (replay.playing) startPlay();
      }
    });
    searchAllBtn.addEventListener("click", () => ctx.searchHistory());
    for (const button of container.querySelectorAll<HTMLElement>(
      "[data-lane]",
    )) {
      button.addEventListener("click", () => {
        const lane = button.dataset.lane;
        if (lane !== "input" && lane !== "model" && lane !== "tools") return;
        filters[lane] = !filters[lane];
        button.classList.toggle("on", filters[lane]);
        button.setAttribute("aria-pressed", String(filters[lane]));
        scheduleRender(false);
      });
    }

    const off = ctx.onData((p) => {
      if (disposed || !p || typeof p !== "object") return;
      switch (p.kind) {
        case "state": {
          convs = p.conversations; // supplied by the finite typed bridge, not a wire decoder
          const prevActive = lastActiveId;
          activeId = p.activeId ?? null;
          lastActiveId = activeId;
          // active 变化（切对话/新对话/首次加载）→ 跟随到当前对话；
          // active 没变时不动——用户可能正手动看历史，被重复 state 拽走很烦。
          if (
            activeId &&
            activeId !== selectedConvId &&
            (activeId !== prevActive ||
              !convs.some((c) => c.id === selectedConvId))
          ) {
            selectConv(activeId);
            return;
          }
          scheduleRender();
          break;
        }
        case "segs": {
          if (!p.convId || !Array.isArray(p.segs)) break;
          if (p.reset || !segsCache.has(p.convId))
            segsCache.set(p.convId, [...p.segs]);
          else segsCache.get(p.convId)?.push(...p.segs);
          if (
            p.convId === selectedConvId &&
            !selectedKey &&
            p.segs.length &&
            !replay.on
          ) {
            selectedKey = p.segs[p.segs.length - 1].key;
            selectSeg(selectedKey, { force: true });
            return;
          }
          scheduleRender();
          break;
        }
        case "seg_detail":
          if (p.key) {
            const ck = `${p.convId}\n${p.key}`;
            pendingSeg.delete(ck);
            detailCache.set(ck, {
              detail: String(p.detail ?? ""),
              seg: p.seg,
              analysis: p.analysis,
            });
            if (p.convId === selectedConvId && p.key === selectedKey)
              scheduleRender(false);
          }
          break;
        default:
          break;
      }
    });

    // 容器尺寸变化（视图显隐/侧栏伸缩/窗口缩放）→ 触发重排，隐藏时建的瘪轴自动重建。
    try {
      const roBody = rulerEl.querySelector(".rtr-tlbody");
      if (roBody && typeof ResizeObserver !== "undefined") {
        tlRO = new ResizeObserver(() => {
          if (roTimer !== undefined) return;
          roTimer = setTimeout(() => {
            roTimer = undefined;
            scheduleRender(false);
          }, 150);
        });
        tlRO.observe(roBody);
      }
    } catch {}

    applyLang();
    scheduleRender(false);
    ctx.readState();

    return () => {
      disposed = true;
      stopPlay();

      if (redrawRaf) cancelAnimationFrame(redrawRaf);
      if (copyTimer !== undefined) clearTimeout(copyTimer);
      if (raf) cancelAnimationFrame(raf);
      if (epsRaf) cancelAnimationFrame(epsRaf);
      if (roTimer !== undefined) clearTimeout(roTimer);
      try {
        tlRO?.disconnect();
      } catch {}
      tlRO = null;
      destroyTl();
      off();
      container.innerHTML = "";
    };
  },
};

export default timeline;
