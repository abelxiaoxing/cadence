import { randomUUID } from "node:crypto";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type {
  Activity,
  ActivityDiscovery,
} from "../../src/service/contracts/activity.ts";
import type { WorkflowRun } from "../../src/service/contracts/workflow.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { App } from "../../web/src/App";
import { observeActivity, staleActivity } from "../../web/src/client/activity";
import {
  activityRoute,
  branchHash,
  rememberBranch,
} from "../../web/src/client/project-route";
import {
  ActivityList,
  type ActivityListProps,
} from "../../web/src/components/workspace/ActivityList";
import { useHistoryDiscovery } from "../../web/src/components/workspace/sidebar/use-history-discovery";
import { TaskSidebar } from "../../web/src/components/workspace/TaskSidebar";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { activityKey } from "../../web/src/navigation/project-activity";

import { transport } from "./fixtures";

const epoch = randomUUID();
function activity(overrides: Partial<Activity> = {}): Activity {
  return {
    id: randomUUID(),
    source: "terminal",
    sessionId: "pi-session",
    cwd: "/project",
    leaf: "abcdef12",
    history: "shared",
    phase: "turn",
    freshness: "current",
    observedAt: Date.now(),
    epoch: null,
    instance: randomUUID(),
    executionCwd: null,
    ...overrides,
  };
}
function discovery(activities = [activity()]): ActivityDiscovery {
  return {
    kind: "activity-discovery",
    epoch,
    observedAt: Date.now(),
    completeness: "complete",
    unavailable: 0,
    projects: [{ path: "/project", activities }],
  };
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it("shows distinct terminal and owner rows without a visible heading, counts or explanatory copy", () => {
  const value = discovery([
    activity(),
    activity(),
    activity({
      source: "workflow",
      epoch,
      phase: "recovering",
      instance: null,
    }),
  ]);
  const html = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <ActivityList value={value} error="" opening={false} onOpen={() => {}} />
    </LocaleProvider>,
  );
  expect(html).not.toMatch(/>Active Pi work<|projects ·|not duplicated/);
  expect(html.match(/Terminal turn \(read-only\)/g)).toHaveLength(2);
  expect(html).toContain("Cadence workflow");
  expect(html).toContain("recovering");
  expect(html).not.toMatch(/Stop|Cancel|completed/);
});
it("groups the selected project's associated work on first discovery, before history or any viewer roster", () => {
  const project = {
    id: "a".repeat(64),
    path: "/project",
    cwd: "/project/sub",
    epoch,
  };
  const a = activity({
    source: "workflow",
    sessionId: null,
    leaf: null,
    instance: null,
    epoch,
    phase: "implementing",
  });
  const b = { ...a, id: randomUUID(), freshness: "stale" as const };
  const reply = activity({ source: "turn", instance: null, epoch });
  const run = { ...reply, source: "workflow" as const, id: randomUUID() };
  const secondRun = { ...run, id: randomUUID() };
  const orphanTurn = {
    ...reply,
    id: randomUUID(),
    sessionId: null,
    leaf: null,
  };
  const otherTurn = { ...orphanTurn, id: randomUUID() };
  const local = [
    secondRun,
    a,
    reply,
    b,
    run,
    orphanTurn,
    otherTurn,
    orphanTurn,
  ];
  vi.stubGlobal("window", {
    location: new URL(`http://127.0.0.1:43210/app?project=${project.id}`),
  });
  const draw = (reports: Activity[], error = "", otherFirst = false) => {
    const value = discovery(reports);
    value.projects.push({
      path: "/other",
      activities: [a, run].map((report) => ({ ...report, cwd: "/other" })),
    });
    if (otherFirst) value.projects.reverse();
    const html = renderToStaticMarkup(
      <App
        project={project}
        discovery={{
          project: project.path,
          value,
          error,
          opening: false,
          onOpen() {},
        }}
      />,
    );
    const sidebar = html.match(
      /<aside class="[^"]*\blp-panel\b[^"]*">(.*?)<\/aside>/s,
    )?.[1];
    expect(sidebar).toContain("Reading conversation history…");
    return (
      sidebar?.match(/aria-label="Active Pi work">(.*?)<\/section>/s)?.[1] ?? ""
    );
  };
  const list = draw(local);
  expect(list.match(/class="conversation-row"/g)).toHaveLength(1);
  expect(list).toContain(
    'class="session-title">Conversation pi-session</span>',
  );
  expect(list).toContain(
    'class="status-dot live history-activity-mark" role="img" aria-label="Working"',
  );
  const work = (html: string) =>
    html.match(/<details class="history-workflows">(.*?)<\/details>/s)?.[1];
  expect(work(list)).toContain(
    'aria-label="Details · Conversation pi-session (3)"',
  );
  expect(work(list)?.match(/<button/g)).toHaveLength(3);
  for (const report of [reply, run, secondRun]) {
    const source =
      report.source === "turn" ? "Cadence turn" : "Cadence workflow";
    expect(work(list)).toContain(
      `title="${source} · ${report.cwd} · ${report.leaf} · ${report.epoch} · ${report.id}"`,
    );
  }
  expect(work(list)).not.toContain("disabled");
  expect(list).not.toMatch(/Stop|Cancel/i);
  const next = draw(
    [...local].reverse().map((r) => ({
      ...r,
      phase: "verifying",
      observedAt: r.observedAt + 60_000,
    })),
    "",
    true,
  );
  expect(next.indexOf(">Conversation pi-session<")).toBeLessThan(
    next.indexOf('title="/other"'),
  );
  const primary = (html: string) =>
    html.match(/<div class="conversation-row">(.*?)<\/button>/s)?.[1];
  expect(primary(next)).toBe(primary(list));
  const targets = (html: string) =>
    work(html)?.match(/<button[^>]*title="[^"]*"/g);
  expect(targets(next)).toEqual(targets(list));
  const disconnected = draw(local, "unavailable");
  expect(disconnected).toContain("Activity list may be incomplete");
  expect(primary(disconnected)).toContain('aria-label="Status out of date"');
  const details = list.match(
    /<details class="history-unlinked">(.*?)<\/details>/s,
  )?.[1];
  expect(details).toContain("Unattributed work · 4");
  expect(details?.match(/Cadence turn · <code>/g)).toHaveLength(2);
  for (const turn of [orphanTurn, otherTurn])
    expect(details).toContain(
      `Cadence turn · <code>${turn.id}</code><br/>turn · Status up to date · /project`,
    );
  expect(details).toContain(
    `<code>${a.id}</code><br/>implementing · Status up to date`,
  );
  expect(details).toContain(
    `<code>${b.id}</code><br/>implementing · Status out of date`,
  );
  expect(details).not.toMatch(/<button|Stop|Cancel/i);
  // The other directory keeps its ordinary rows, even for the very same
  // producer, session and run. Only its unattributed one is disabled.
  expect(list.match(/<button\b[^>]*class="session-item/g)).toHaveLength(6);
  const other = list.split('title="/other"')[1];
  const buttons = [...other.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)];
  expect(buttons).toHaveLength(2);
  for (const [disabled, label, phase] of [
    [true, "Unattributed work", "implementing"],
    [false, "Cadence workflow", "turn"],
  ] as const) {
    const rows = buttons.filter(
      ([, attrs]) => /\sdisabled(?:=|\s|$)/.test(attrs) === disabled,
    );
    expect(rows).toHaveLength(1);
    const [, attrs, body] = rows[0];
    expect(attrs).toContain('class="session-item activity-row running"');
    expect(attrs).toContain(`Cadence workflow · ${phase}`);
    expect(attrs).toContain("/other");
    expect(body).toContain(`<span class="session-title">${label}</span>`);
    expect(body).toContain(`<span>${phase}</span>`);
    // Root path and routine "Status up to date" are never repeated in the row body.
    expect(body).not.toContain(">/other<");
    expect(body).not.toContain("Status up to date");
  }
});
it("requires shared history and the matching kind of producer identity to group cold reports", () => {
  const terminal = activity();
  const second = { ...terminal, instance: randomUUID() };
  const raw = [
    { ...terminal, instance: null, epoch },
    { ...terminal, source: "workflow" as const }, // Instance, but no epoch.
  ];
  const html = renderToStaticMarkup(
    <ActivityList
      project="/project"
      awaitingHistory
      value={discovery([terminal, second, terminal, ...raw])}
      error=""
      opening={false}
      onOpen={() => {}}
    />,
  );
  // Exact duplicate removed; same activity ID from a different instance kept.
  expect(html).toContain('aria-label="Details · Conversation pi-session (2)"');
  for (const a of [terminal, second])
    expect(html).toContain(`${a.instance} · ${a.id}"`);
  expect(html.match(/class="session-item activity-row/g)).toHaveLength(
    raw.length,
  );
});
it("keeps same-session terminals with unshared history in exact, read-only details before and after history loads", () => {
  const a = activity({
    instance: "instance-one",
    id: "activity-one",
    history: "unavailable",
  });
  const b = {
    ...a,
    instance: "instance-two",
    id: "activity-two",
    leaf: "abcd1234",
  };
  const onOpen = vi.fn(),
    command = vi.fn();
  const client = new ServiceClient(transport({ workbenchCommand: command }));
  const draw = (loaded: boolean, reports: Activity[]) => {
    const props = {
      project: a.cwd,
      value: discovery(reports),
      error: "",
      opening: false,
      onOpen,
    };
    return renderToStaticMarkup(
      loaded ? (
        <TaskSidebar
          client={client}
          taskId={null}
          scope={null}
          runs={[]}
          canCancel={false}
          canceling={new Set()}
          onCancel={command}
          onTask={onOpen}
          onScope={onOpen}
          onConversation={onOpen}
          discovery={props}
          chats={[
            {
              id: "pi-session",
              title: "Local namesake",
              origin: "webui",
              status: "completed",
              leaf: null,
              updatedAt: Date.now(),
            },
          ]}
        />
      ) : (
        <ActivityList {...props} awaitingHistory />
      ),
    );
  };
  for (const loaded of [false, true]) {
    const html = draw(loaded, [a, b, a]);
    const details = (source: string) =>
      source.match(/<details class="history-unlinked">(.*?)<\/details>/s)?.[1];
    expect(details(draw(loaded, [b, b, a]))).toBe(details(html));
    expect(details(html)).toContain("Unattributed work · 2");
    expect(details(html)).not.toMatch(/<button|<a |Stop|Cancel/);
    const rows =
      details(html)?.match(/<p class="panel-hint"[^>]*>.*?<\/p>/gs) ?? [];
    expect(rows).toHaveLength(2);
    for (const report of [a, b]) {
      const row = rows.find((r) =>
        r.includes(`<code>instance: ${report.instance}</code>`),
      );
      expect(row).toContain(`<code>id: ${report.id}</code>`);
      expect(row).toContain(`<code>leaf: ${report.leaf}</code>`);
      expect(row).toContain("Read-only");
    }
    expect(html).not.toContain("history-activity-mark");
    expect(html).not.toContain('title="Conversation pi-session"');
    if (loaded)
      expect(html.split('class="task-list"')[1]).toContain(
        'title="Local namesake"',
      );
  }
  expect(onOpen).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});
it("partial empty observation never claims everything finished; Chinese text and unattributed rows stay explicit", () => {
  const value = {
    ...discovery([activity({ sessionId: null, freshness: "unknown" })]),
    completeness: "partial" as const,
  };
  const html = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <ActivityList value={value} error="" opening={false} onOpen={() => {}} />
    </LocaleProvider>,
  );
  expect(html).toContain("活动列表可能不完整。");
  expect(html).toContain("无法归属的工作");
  expect(html).toContain("disabled");
  const empty = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <ActivityList
        value={{ ...value, projects: [] }}
        error=""
        opening={false}
        onOpen={() => {}}
      />
    </LocaleProvider>,
  );
  expect(empty).toContain("Activity list may be incomplete");
});
it("leaves no sidebar block while loading, when empty or when every row is represented in history", () => {
  const flow = activity({ source: "workflow", epoch, instance: null });
  for (const value of [undefined, discovery([]), discovery([flow])]) {
    const html = renderToStaticMarkup(
      <ActivityList
        value={value}
        represented={new Set([activityKey("/project", flow)])}
        error=""
        opening={false}
        onOpen={() => {}}
      />,
    );
    expect(html).toBe("");
  }
});
it("a failed observation marks retained work unknown and bounds its lifetime without inventing historical success", () => {
  const value = discovery();
  expect(
    staleActivity(value, Date.now()).projects[0].activities[0].freshness,
  ).toBe("unknown");
  expect(staleActivity(value, Date.now() + 120001)).toMatchObject({
    projects: [],
    completeness: "partial",
  });
});
it("pins only the selected directory's exact work through expired and incomplete reads until a complete observation", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement,
  );
  const client = new ServiceClient(transport());
  const no = vi.fn(),
    a = activity(),
    b = { ...a, instance: randomUUID() };
  const orphan = activity({
    source: "workflow",
    phase: "research",
    sessionId: null,
    instance: null,
    epoch,
  });
  let workflows: WorkflowRun[] | undefined;
  const first = discovery([a, b, a, orphan]);
  first.projects.push({
    path: "/other",
    activities: [a, orphan].map((report) => ({ ...report, cwd: "/other" })),
  });
  let response: ActivityDiscovery | undefined = first;
  let selected = "/project",
    tree!: ReturnType<typeof TaskSidebar>;
  let observed: Pick<ActivityListProps, "value" | "error"> = { error: "" };
  // Keep both the prefix and the sidebar hooks mounted while the real poller
  // publishes. Only serialize the returned rows; this is not a layout test.
  function Probe() {
    const feed = useHistoryDiscovery({
      ...observed,
      project: selected,
      opening: false,
      onOpen: no,
    });
    tree = TaskSidebar({
      client,
      taskId: null,
      scope: null,
      runs: [],
      canCancel: false,
      canceling: new Set(),
      onCancel: no,
      onTask: no,
      onScope: no,
      discovery: feed,
      workflows,
      canCancelWorkflow: () => true,
      onCancelWorkflow: no,
      chats: ["Earlier", "Local"].map((title, i) => ({
        title,
        id: i ? "pi-session" : "past",
        updatedAt: Date.now() - i * 1000,
        origin: "webui",
        status: "completed",
        leaf: null,
      })),
    });
    return null;
  }
  const render = () => root.render(<Probe />);
  const read = vi.fn(async () => {
    if (!response) throw Error("unavailable");
    return response;
  });
  const close = observeActivity(
    epoch,
    (value, error) => {
      observed = { value, error };
      render();
    },
    no,
    read,
  );
  const tick = (ms = 3000) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const check = (count: number, label?: string, other = false) => {
    const html = renderToStaticMarkup(tree);
    expect(html.match(/title="Local"/g)).toHaveLength(1);
    expect(
      html.indexOf('title="Local"') < html.indexOf('title="Earlier"'),
    ).toBe(!!count);
    // Running conversations stay inside Conversation history (never floating above it).
    expect(
      html.indexOf('title="Local"') > html.indexOf('class="task-list"'),
    ).toBe(true);
    expect(html.includes("history-activity-mark")).toBe(!!count);
    expect(
      html.match(/class="history-run history-terminal"/g) ?? [],
    ).toHaveLength(count);
    if (label) expect(html).toContain(`role="img" aria-label="${label}"`);
    if (label !== "Working") expect(html).not.toContain('aria-label="Working"');
    expect(html.includes('title="/other"')).toBe(other);
    if (other) {
      expect(html.indexOf("activity-dock")).toBeGreaterThan(
        html.indexOf('class="task-list"'),
      );
    }
    expect(html).not.toMatch(/conversation-stop|Cancel workflow|Cancel run/);
    return html;
  };
  try {
    await tick(0);
    expect(check(2, "Working", true)).toContain(`<code>${orphan.id}</code>`);
    response = undefined;
    await tick();
    check(2, "Status out of date", true);
    await tick(120000);
    expect(read.mock.calls.length).toBeGreaterThan(40);
    expect(observed.value?.projects).toEqual([]);
    const expired = check(2, "Status out of date");
    const details = (html: string) =>
      html.match(/<details class="history-unlinked">(.*?)<\/details>/s)?.[1];
    expect(details(expired)).toContain("Unattributed work · 1");
    expect(details(expired)).toContain(
      `<code>${orphan.id}</code><br/>research · Status out of date`,
    );
    expect(details(expired)).not.toMatch(/<button|Status up to date/);
    // The gateway is still unavailable. A matching real roster replaces that
    // exact display identity; only its row can offer the owner's Stop.
    workflows = [
      {
        id: orphan.id,
        epoch,
        goal: "Inspect",
        phase: "research",
        status: "running",
        steps: [],
        notice: "",
        mergedCommit: null,
        humanReviewed: false,
      },
    ];
    await act(async () => render());
    const joined = details(renderToStaticMarkup(tree));
    expect(joined).toContain("Unattributed work · 1");
    expect(joined).toContain(`Show workflow progress · Inspect · ${orphan.id}`);
    expect(joined).toContain(
      `aria-label="Cancel workflow — request stop · Inspect · ${orphan.id}">`,
    );
    expect(joined).not.toContain(`<code>${orphan.id}</code>`);
    workflows = [];
    response = { ...discovery([]), completeness: "partial", unavailable: 1 };
    await tick();
    const partial = check(2, "Status out of date");
    for (const report of [a, b])
      expect(partial).toContain(`${report.instance} · ${report.id}`);
    response = { ...response, projects: discovery([a]).projects };
    await tick();
    expect(check(2, "Working")).toContain("Status out of date ·");
    response = discovery([b]);
    await tick();
    const complete = check(1, "Working");
    expect(complete).not.toContain(a.instance);
    expect(complete).not.toContain("history-unlinked");
    response = discovery([]);
    await tick();
    check(0);
    // Incompatible terminals stay in local discovery, never in the
    // namesake's history. Only a complete observation can retire them.
    const unshared = { ...a, history: "unavailable" as const };
    response = discovery([unshared]);
    await tick();
    response = { ...discovery([]), completeness: "partial", unavailable: 1 };
    await tick();
    const stale = renderToStaticMarkup(tree);
    expect(details(stale)).toContain(
      `<code>instance: ${unshared.instance}</code>`,
    );
    expect(details(stale)).toContain(`<code>id: ${unshared.id}</code>`);
    expect(details(stale)).toContain("Status out of date");
    expect(details(stale)).not.toMatch(/<button|<a |Stop|Cancel/);
    expect(stale).not.toContain("history-activity-mark");
    response = discovery([]);
    await tick();
    expect(check(0)).not.toContain(unshared.instance);
    // No retained identity crosses a directory, gateway epoch or access denial.
    for (const reset of ["directory", "epoch", "forbidden"]) {
      response = first;
      await tick();
      check(2, "Working", true);
      response = { ...discovery([]), completeness: "partial" };
      await tick();
      if (reset === "directory") selected = "/other";
      else if (reset === "epoch")
        observed = { value: { ...response, epoch: randomUUID() }, error: "" };
      else observed = { error: "forbidden" };
      await act(async () => render());
      check(0);
      selected = "/project";
      await tick();
      check(0);
    }
  } finally {
    close();
    await act(async () => root.unmount());
  }
});
it("late open/refresh discovers newly started work; polling is serialized, cancellable, and late replies cannot navigate", async () => {
  vi.useFakeTimers();
  let finish!: (value: ActivityDiscovery) => void;
  let signal!: AbortSignal;
  const read = vi.fn((s: AbortSignal) => {
    signal = s;
    return new Promise<ActivityDiscovery>((r) => {
      finish = r;
    });
  });
  const publish = vi.fn(),
    changed = vi.fn();
  const close = observeActivity(epoch, publish, changed, read);
  await vi.advanceTimersByTimeAsync(60000);
  expect(read).toHaveBeenCalledTimes(1);
  finish({ ...discovery(), projects: [] });
  await vi.advanceTimersByTimeAsync(3000);
  expect(read).toHaveBeenCalledTimes(2);
  finish(discovery());
  await vi.advanceTimersByTimeAsync(0);
  expect(publish.mock.calls.at(-1)?.[0].projects).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(3000);
  close();
  expect(signal.aborted).toBe(true);
  const count = publish.mock.calls.length;
  finish(discovery());
  await vi.advanceTimersByTimeAsync(60000);
  expect(publish).toHaveBeenCalledTimes(count);
  expect(vi.getTimerCount()).toBe(0);
  expect(changed).not.toHaveBeenCalled();
});
it("owner/gateway identity changes cannot become fresh old-context data; a new subscription sees remaining work", async () => {
  vi.useFakeTimers();
  const publish = vi.fn(),
    changed = vi.fn();
  const replacement = randomUUID();
  const close = observeActivity(epoch, publish, changed, async () => ({
    ...discovery(),
    epoch: replacement,
  }));
  await vi.advanceTimersByTimeAsync(9000);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledWith(undefined, "stale");
  close();
  const reopen = observeActivity(epoch, publish, changed, async () =>
    discovery(),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(publish.mock.calls.at(-1)?.[0].projects).toHaveLength(1);
  reopen();
});
it("activity links select exact Pi branch identities, not file paths", () => {
  expect(activityRoute("#chat=pi-session&activity=1&leaf=abcdef12")).toEqual({
    selected: true,
    leaf: "abcdef12",
  });
  expect(activityRoute("#chat=pi-session&activity=1&leaf=/etc/passwd")).toEqual(
    { selected: false, leaf: null },
  );
});

it("the address keeps the branch shown: only the leaf is written, and only a valid entry id", () => {
  expect(branchHash("#chat=pi-session", "abcdef12")).toBe(
    "#chat=pi-session&leaf=abcdef12",
  );
  // What was written reads back as that branch of that conversation.
  expect(
    activityRoute(branchHash("#chat=pi-session", "abcdef12"), "pi-session"),
  ).toEqual({ selected: false, leaf: "abcdef12" });
  // Following the latest again removes the leaf and keeps the rest.
  expect(branchHash("#chat=pi-session&activity=1&leaf=abcdef12", null)).toBe(
    "#chat=pi-session&activity=1",
  );
  expect(branchHash("#chat=pi-session&leaf=abcdef12", "0011aabb")).toBe(
    "#chat=pi-session&leaf=0011aabb",
  );
  expect(() => branchHash("#chat=pi-session", "/etc/passwd")).toThrow();
});

it("the branch shown is replaced into its own conversation's address, without a navigation", () => {
  const location = {
    hash: "#chat=pi-session",
    pathname: "/app",
    search: "?project=fixture",
  };
  const replaceState = vi.fn((_state: unknown, _title: string, url: string) => {
    location.hash = url.slice(url.indexOf("#"));
  });
  vi.stubGlobal("window", { location });
  vi.stubGlobal("location", location);
  vi.stubGlobal("history", { state: { cadenceCwd: "/p" }, replaceState });
  rememberBranch("pi-session", "abcdef12");
  // The entry is replaced with its state kept: no pushed entry, no hashchange.
  expect(replaceState).toHaveBeenCalledWith(
    { cadenceCwd: "/p" },
    "",
    "/app?project=fixture#chat=pi-session&leaf=abcdef12",
  );
  rememberBranch("pi-session", "abcdef12");
  expect(replaceState).toHaveBeenCalledTimes(1);
  // Another conversation's address is never rewritten.
  rememberBranch("other-session", "0011aabb");
  expect(replaceState).toHaveBeenCalledTimes(1);
  rememberBranch("pi-session", null);
  expect(location.hash).toBe("#chat=pi-session");
});

it("R3: an activity branch never applies to another conversation after navigation", () => {
  const hash = "#chat=pi-session&activity=1&leaf=abcdef12";
  expect(activityRoute(hash, "pi-session")).toEqual({
    selected: true,
    leaf: "abcdef12",
  });
  expect(activityRoute(hash, "fork-session")).toEqual({
    selected: false,
    leaf: null,
  });
  expect(activityRoute("#chat=new-session", "new-session")).toEqual({
    selected: false,
    leaf: null,
  });
});

it("R4: deduplication hides only exact owner work actually represented, never unassociated or changed-epoch work", () => {
  const flow = activity({ source: "workflow", epoch, instance: null });
  const native = activity();
  const render = (represented: string[]) =>
    renderToStaticMarkup(
      <LocaleProvider initial="en">
        <ActivityList
          value={discovery([flow, native])}
          represented={new Set(represented)}
          error=""
          opening={false}
          onOpen={() => {}}
        />
      </LocaleProvider>,
    );
  expect(render([])).toContain("Cadence workflow");
  expect(render([activityKey("/project", flow)])).not.toContain(
    "Cadence workflow",
  );
  expect(render([activityKey("/project", flow)])).toContain(
    "Terminal turn (read-only)",
  );
  expect(
    render([activityKey("/project", { ...flow, epoch: randomUUID() })]),
  ).toContain("Cadence workflow");
  expect(render([activityKey("/other", flow)])).toContain("Cadence workflow");
});

it("terminal identity uses the instance, not its absent owner epoch or shared session", () => {
  const a = activity(),
    b = { ...a, instance: randomUUID(), history: "unavailable" as const };
  const html = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <ActivityList
        value={discovery([a, b])}
        represented={new Set([activityKey("/project", a)])}
        error=""
        opening={false}
        onOpen={() => {}}
      />
    </LocaleProvider>,
  );
  expect(html.match(/Terminal turn \(read-only\)/g)).toHaveLength(1);
  expect(html).toContain("Read-only");
  expect(html).toContain("disabled");
});

it("R6: an incompatible history scope displays the activity and disables transcript navigation", () => {
  const html = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <ActivityList
        value={discovery([activity({ history: "unavailable" })])}
        error=""
        opening={false}
        onOpen={() => {}}
      />
    </LocaleProvider>,
  );
  expect(html).toContain("Read-only");
  expect(html).toContain("disabled");
  expect(html).toContain("pi-session");
});

it("docks other-folder activity below history with concise folder cards, titles, and no repeated paths or raw UUID titles", () => {
  const value: ActivityDiscovery = {
    kind: "activity-discovery",
    epoch,
    observedAt: Date.now(),
    completeness: "complete",
    unavailable: 0,
    projects: [
      {
        path: "C:\\work\\cadence",
        activities: [
          activity({
            cwd: "C:\\work\\cadence",
            sessionId: "01a2a1c6-a2b6-7489-8286-111111111111",
            title: "优化左侧栏多仓库展示",
          }),
        ],
      },
      {
        path: "C:\\tools\\whisper",
        activities: [
          activity({
            cwd: "C:\\tools\\whisper",
            sessionId: "01a2a1f9-b841-7719-a2fc-222222222222",
            title: null,
          }),
        ],
      },
    ],
  };
  const html = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <ActivityList
        project="C:\\work\\other"
        value={value}
        error=""
        opening={false}
        onOpen={() => {}}
      />
    </LocaleProvider>,
  );
  expect(html).toContain("其他文件夹");
  expect(html).toContain('class="activity-project-name">cadence</span>');
  expect(html).toContain('class="activity-project-name">whisper</span>');
  expect(html).toContain(
    '<span class="session-sub">优化左侧栏多仓库展示</span>',
  );
  // Single-activity folders merge into one compact card without a separate group header or repeated path text.
  expect(html).not.toContain("activity-project-header");
  expect(html).not.toContain(">C:\\work\\cadence<");
  expect(html).not.toContain(">C:\\tools\\whisper<");
  // Healthy rows show a compact stage badge without redundant "状态最新" text or raw UUID titles.
  expect(html).toContain("<span>终端</span>");
  expect(html).not.toContain(">状态最新<");
  expect(html).not.toContain(">01a2a1c6-a2b6-7489-8286-111111111111<");
  expect(html).not.toContain(">01a2a1f9-b841-7719-a2fc-222222222222<");
  // Full diagnostics remain accessible in button tooltips.
  expect(html).toContain("C:\\work\\cadence");
  expect(html).toContain("01a2a1f9-b841-7719-a2fc-222222222222");
});
