// Pure timeline/read projection and SSR. No DOM/CSP/focus or native outcome evidence.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { formatCompactDuration } from "../../src/compact-duration.ts";
import { ServiceClient } from "../../src/service-client.ts";
import type {
  HistoryRecord,
  RunProjection,
} from "../../src/service-contract.ts";
import { GlobalSearchModal } from "../../web/src/components/history/GlobalSearchModal";
import { RunSummary } from "../../web/src/components/workspace/RunSummary";
import { emptySearchWindow } from "../../web/src/history/search-summary";
import { timelineBridge } from "../../web/src/timeline/timeline-adapter";
import type { TimelineData } from "../../web/src/timeline/timeline-client.ts";
import {
  ensureVisStylesheet,
  resetVisStylesheetForTest,
  visStyleHref,
} from "../../web/src/timeline/vis-style";
import { context, coverage, cursor, hash, id, transport } from "./fixtures";

afterEach(() => {
  resetVisStylesheetForTest();
  vi.unstubAllGlobals();
});

it("a zero-hit window with continuation is never search completion", () => {
  const seed = { ...cursor(), query: "needle" };
  expect(
    emptySearchWindow({
      cursor: seed,
      hits: [],
      next: { ...seed, offset: 4 },
      coverage,
    }),
  ).toBe("No matches yet.");
  expect(
    emptySearchWindow({ cursor: seed, hits: [], next: null, coverage }),
  ).toBe("No matches");
});
it("binds the empty history combobox to its own listbox with no stale selection", () => {
  const html = renderToStaticMarkup(
    <GlobalSearchModal
      seed={cursor()}
      client={new ServiceClient(transport())}
      onHit={() => {}}
      onClose={() => {}}
    />,
  );
  const input = html.match(/<input[^>]+role="combobox"[^>]*>/)?.[0];
  const list = html.match(/<div role="listbox"[^>]+>/)?.[0];
  const id = input?.match(/aria-controls="([^"]+)"/)?.[1];
  expect(id).toBeTruthy();
  expect(list).toContain(`id="${id}"`);
  expect(input).toContain('aria-expanded="false"');
  expect(html).not.toMatch(/aria-activedescendant|role="option"/);
});
it.each([
  [undefined, "—"],
  [999, "999ms"],
  [59_500, "59.5s"],
  [59_949, "59.9s"],
  [59_950, "1m0s"],
  [60_000, "1m0s"],
  [119_499, "1m59s"],
  [119_500, "2m0s"],
] as const)(
  "keeps timeline tenths until the minute rollover at %s ms",
  (ms, label) => {
    expect(formatCompactDuration(ms, "timeline")).toBe(label);
  },
);
it("whole timeline bridge retains real worker-local clock domains without inventing overlap/duration", () => {
  const taskId = id(),
    runId = id(),
    epoch = id();
  const records: HistoryRecord[] = [9, 9000].map((ms, n) => ({
    kind: "capture-fact",
    recordId: id(),
    committedSeq: String(n + 1),
    link: { epoch, taskId, runId, childRunId: id() },
    capture: {
      source: { first: 1, last: 1, firstObservedMs: ms, lastObservedMs: ms },
      event: { kind: "ready", requestProtocol: 2 },
    },
  }));
  const received: TimelineData[] = [];
  let opened = 0,
    searches = 0;
  const bridge = timelineBridge(
    taskId,
    records,
    () => {
      opened++;
    },
    () => {
      searches++;
    },
  );
  const off = bridge.onData((value) => received.push(value));
  bridge.readState();
  bridge.readSegments(taskId);
  const value = received.find((data) => data.kind === "segs");
  if (value?.kind !== "segs") throw new Error("missing-segments");
  expect(value.segs.map((s) => s.t)).toEqual([0, 1000]);
  expect(value.segs.map((s) => s.dur)).toEqual([undefined, undefined]);
  expect(value.segs[0].clock).toContain("9–9 ms");
  expect(value.segs[1].clock).toContain("9000–9000 ms");
  expect(value.segs.every((s) => s.clock.includes("not aligned"))).toBe(true);
  bridge.readSegment(taskId, value.segs[0].key);
  bridge.openDetail(taskId, value.segs[1].key);
  bridge.searchHistory();
  expect(received.at(-1)).toMatchObject({ kind: "seg_detail" });
  expect(opened).toBe(1);
  expect(searches).toBe(1);
  const count = received.length;
  off();
  bridge.readState();
  expect(received).toHaveLength(count);
});
it("ported timeline has no dormant wall-clock/idle analysis or inline stylesheet", () => {
  const source = readFileSync("web/src/timeline/timeline-client.ts", "utf8");
  expect(source).not.toMatch(
    /Date\.now|activeWindow|flowTick|flowLive|convToolMs|totalMs|<style>/,
  );
  expect(source).toContain("Local timeline vendor unavailable");
  for (const tab of ["overview", "preview", "raw", "source"])
    expect(source).toContain(`"${tab}"`);
  expect(source).toContain("stopPlay()");
  expect(source).toContain("off()");
});
it("unknown native outcomes stay unknown even in historical summaries", () => {
  const c = context();
  if (!c.task) throw new Error("fixture");
  const run: RunProjection = {
    taskId: c.task.id,
    runId: id(),
    childRunId: null,
    assignmentId: null,
    admission: {
      operationId: id(),
      commandId: id(),
      kind: "start",
      context: c,
      assignments: [{ assignmentId: "inspect", childRunId: id() }],
      graph: { recordId: id(), revision: 1, sha256: hash },
    },
    lifecycle: "settled",
    outcome: "unknown",
    settlement: null,
    reason: null,
    publication: "uncertain",
    coverage,
    result: null,
  };
  const html = renderToStaticMarkup(<RunSummary run={run} historical />);
  expect(html).toContain("unknown");
  expect(html).toContain("No settlement recorded");
  expect(html).toContain("Recorded view");
  expect(html).not.toContain("completed");
});

it("carries the observed tool name into the shared list, legend and lane palette", () => {
  const ids = { taskId: id(), runId: id(), childRunId: id(), epoch: id() };
  const facts: HistoryRecord[] = ["read", "write", "read"].map((name, n) => ({
    kind: "capture-fact",
    recordId: id(),
    committedSeq: String(n + 1),
    link: ids,
    capture: {
      source: {
        first: n + 1,
        last: n + 1,
        firstObservedMs: n,
        lastObservedMs: n,
      },
      event: {
        kind: "tool-start",
        name,
        callId: id(),
        argsDetailId: null,
        source: { disposition: "unavailable", value: null },
        declaration: null,
      },
    },
  }));
  const bridge = timelineBridge(
    ids.taskId,
    facts,
    () => {},
    () => {},
  );
  const messages: TimelineData[] = [];
  bridge.onData((data) => messages.push(data));
  bridge.readSegments(ids.taskId);
  const message = messages[0];
  expect(
    message.kind === "segs" && message.segs.map((s) => s.meta?.tool),
  ).toEqual(["read", "write", "read"]);
});

it("attributes updates only to a unique named endpoint on this page for the same epoch, run, worker and call", () => {
  type Capture = Extract<HistoryRecord, { kind: "capture-fact" }>;
  const link = { taskId: id(), runId: id(), childRunId: id(), epoch: id() };
  const other = { ...link, childRunId: id() };
  const shared = id(),
    noName = id(),
    conflict = id();
  const facts: Capture[] = [];
  const fact = (event: Capture["capture"]["event"], scope = link) => {
    const n = facts.length + 1;
    facts.push({
      kind: "capture-fact",
      committedSeq: String(n),
      recordId: id(),
      link: scope,
      capture: {
        event,
        source: { first: n, last: n, firstObservedMs: n, lastObservedMs: n },
      },
    });
  };
  const source = { disposition: "unavailable" as const, value: null };
  const start = (callId: string, name: string) => ({
    kind: "tool-start" as const,
    callId,
    name,
    argsDetailId: null,
    declaration: null,
    source,
  });
  const end = (callId: string, name: string) => ({
    kind: "tool-end" as const,
    callId,
    name,
    resultDetailId: id(),
    declaration: null,
    source,
    isError: false,
    association: "execution-only" as const,
    startObserved: true,
  });
  const update = (callId: string) => ({
    kind: "tool-update" as const,
    callId,
    semantics: "snapshot" as const,
    detailId: id(),
  });
  fact(start(shared, "read"));
  fact(update(shared));
  fact(end(shared, "read"));
  fact(update(shared), other); // Only the later end is loaded.
  fact(end(shared, "write"), other);
  fact(update(shared), { ...link, epoch: id() });
  fact(update(shared), { ...link, runId: id() });
  fact(update(noName));
  fact(start(conflict, "read"));
  fact(update(conflict));
  fact(end(conflict, "write"));
  const original = structuredClone(facts);
  const bridge = timelineBridge(
    link.taskId,
    facts,
    () => {},
    () => {},
  );
  const messages: TimelineData[] = [];
  bridge.onData((data) => messages.push(data));
  bridge.readSegments(link.taskId);
  const message = messages[0];
  if (message.kind !== "segs") throw Error("missing-segments");
  expect(message.segs.map((s) => s.meta?.tool)).toEqual([
    "read",
    "read",
    "read",
    "write",
    "write",
    undefined,
    undefined,
    undefined,
    "read",
    undefined,
    "write",
  ]);
  expect(message.segs.map((s) => s.key)).toEqual(
    original.map((f) => f.recordId),
  );
  expect(facts).toEqual(original);
});

it("lazily mounts the same-origin vis-timeline stylesheet before cadence.css, deduplicates and retries on error", async () => {
  const buildId = "a".repeat(64);
  expect(visStyleHref(buildId)).toBe(`/ui/${buildId}/assets/vis-timeline.css`);
  expect(visStyleHref(undefined)).toBeNull();
  // SSR / non-DOM environments resolve cleanly without touching document.
  await expect(ensureVisStylesheet(buildId)).resolves.toBeUndefined();

  type StubLink = {
    rel: string;
    href: string;
    sheet: object | null;
    attrs: Record<string, string>;
    listeners: Map<string, Set<() => void>>;
    removed: boolean;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    addEventListener(type: string, fn: () => void): void;
    removeEventListener(type: string, fn: () => void): void;
    dispatch(type: string): void;
    remove(): void;
  };
  const cadenceLink = {
    rel: "stylesheet",
    href: `/ui/${buildId}/assets/cadence.css`,
  };
  const headChildren: unknown[] = [cadenceLink];
  const created: StubLink[] = [];
  vi.stubGlobal("document", {
    createElement: () => {
      const link: StubLink = {
        rel: "",
        href: "",
        sheet: null,
        attrs: {},
        listeners: new Map(),
        removed: false,
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        getAttribute(k) {
          return k === "href" ? this.href : (this.attrs[k] ?? null);
        },
        addEventListener(type, fn) {
          const set = this.listeners.get(type) ?? new Set();
          set.add(fn);
          this.listeners.set(type, set);
        },
        removeEventListener(type, fn) {
          this.listeners.get(type)?.delete(fn);
        },
        dispatch(type) {
          for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
        },
        remove() {
          this.removed = true;
          const index = headChildren.indexOf(this);
          if (index >= 0) headChildren.splice(index, 1);
        },
      };
      created.push(link);
      return link;
    },
    head: {
      querySelector(selector: string) {
        if (selector.includes("data-cadence-vis-style"))
          return (
            created.find(
              (l) => !l.removed && "data-cadence-vis-style" in l.attrs,
            ) ?? null
          );
        return headChildren[0] ?? null;
      },
      insertBefore(node: unknown, before: unknown) {
        const index = headChildren.indexOf(before);
        headChildren.splice(index >= 0 ? index : headChildren.length, 0, node);
      },
      appendChild(node: unknown) {
        headChildren.push(node);
      },
    },
  });

  // First attempt fails -> removes link and allows retry.
  const failed = ensureVisStylesheet(buildId);
  expect(created).toHaveLength(1);
  expect(headChildren[0]).toBe(created[0]);
  expect(created[0].href).toBe(`/ui/${buildId}/assets/vis-timeline.css`);
  created[0].dispatch("error");
  await expect(failed).rejects.toThrow("vis-style-unavailable");
  expect(created[0].removed).toBe(true);

  // Retry succeeds and deduplicates concurrent/subsequent calls.
  const first = ensureVisStylesheet(buildId);
  const second = ensureVisStylesheet(buildId);
  expect(first).toBe(second);
  expect(created).toHaveLength(2);
  created[1].sheet = {};
  created[1].dispatch("load");
  await expect(first).resolves.toBeUndefined();
  await expect(ensureVisStylesheet(buildId)).resolves.toBeUndefined();
  expect(created).toHaveLength(2);

  // Switching buildId replaces the stale stylesheet link instead of reusing old pending state.
  const nextBuildId = "b".repeat(64);
  const replaced = ensureVisStylesheet(nextBuildId);
  expect(created[1].removed).toBe(true);
  expect(created).toHaveLength(3);
  expect(created[2].href).toBe(`/ui/${nextBuildId}/assets/vis-timeline.css`);
  // Attaching while an existing matching link is still loading reuses it without duplicating.
  resetVisStylesheetForTest();
  const attached = ensureVisStylesheet(nextBuildId);
  expect(created).toHaveLength(3);
  created[2].sheet = {};
  created[2].dispatch("load");
  await expect(replaced).resolves.toBeUndefined();
  await expect(attached).resolves.toBeUndefined();
});
