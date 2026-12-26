// A conversation's rename and archive: the two owner commands, what their
// outcomes leave with a row, and the sidebar markup. Pure and SSR only: no
// pointer, focus or real owner is exercised here.
import { act, Children, isValidElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ChatSummary,
  WorkbenchCommand,
} from "../../src/service/contracts/workbench.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { publicError } from "../../src/service-contract.ts";
import {
  archiveCommand,
  conversationCommand,
  conversationName,
  renameCommand,
} from "../../web/src/client/conversation-admin";
import type { useConversationHistory } from "../../web/src/client/use-conversation-history";
import {
  ArchivedList,
  ConversationRow,
  settleRow,
} from "../../web/src/components/workspace/ConversationRow";
import { conversationTitle } from "../../web/src/components/workspace/sidebar/conversation-title";
import { TaskSidebar } from "../../web/src/components/workspace/TaskSidebar";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { id, transport } from "./fixtures";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const chat = (title: string, more: Partial<ChatSummary> = {}): ChatSummary => ({
  id: id(),
  title,
  leaf: "leaf",
  status: "completed",
  updatedAt: new Date(2026, 10, 10, 9, 5).getTime(),
  origin: "webui",
  ...more,
});

it("a typed name is one trimmed line of at most 100 characters; an empty one clears the name", () => {
  expect(conversationName("  Fix the login page \n")).toBe(
    "Fix the login page",
  );
  // A pasted tab or line break is a space, never a second line.
  expect(conversationName("a\tb\r\nc")).toBe("a b c");
  expect(conversationName("   ")).toBe("");
  // Code points, not UTF-16 units: a hundred emoji fit, one more does not.
  expect(conversationName("😀".repeat(100))).toBe("😀".repeat(100));
  expect(conversationName("😀".repeat(101))).toBeNull();
  expect(conversationName("训".repeat(101))).toBeNull();
});
it("each request is one command; only an answer with no effect is a refusal", async () => {
  const sent: WorkbenchCommand[] = [];
  const answer = (reply: (command: WorkbenchCommand) => unknown) =>
    new ServiceClient({
      ...transport(),
      workbenchCommand: async (command: WorkbenchCommand) => {
        sent.push(command);
        return reply(command);
      },
    });
  const session = id();
  const accepted = answer((command) => ({
    kind: "ok",
    value: { kind: "accepted", commandId: command.commandId },
  }));
  expect(
    await conversationCommand(accepted, renameCommand(session, "New name")),
  ).toEqual({ kind: "accepted" });
  expect(
    await conversationCommand(accepted, archiveCommand(session, true)),
  ).toEqual({ kind: "accepted" });
  expect(sent).toMatchObject([
    { kind: "conversation-rename", conversationId: session, name: "New name" },
    { kind: "conversation-archive", conversationId: session, archived: true },
  ]);
  expect(new Set(sent.map((command) => command.commandId)).size).toBe(2);
  const refusal = (effect: "none" | "uncertain") =>
    answer(() => ({ kind: "error", error: publicError("conflict", effect) }));
  expect(
    await conversationCommand(refusal("none"), renameCommand(session, "x")),
  ).toEqual({ kind: "refused", code: "conflict" });
  // An uncertain effect, a lost reply or an answer for another command may
  // have taken effect: never reported as refused, never sent again.
  expect(
    await conversationCommand(
      refusal("uncertain"),
      renameCommand(session, "x"),
    ),
  ).toEqual({ kind: "unknown", code: "conflict" });
  const before = sent.length;
  expect(
    await conversationCommand(
      answer(() => {
        throw new Error("offline");
      }),
      archiveCommand(session, false),
    ),
  ).toEqual({ kind: "unknown", code: "unavailable" });
  expect(sent.length).toBe(before + 1);
  // A shape the client itself refuses reaches no owner.
  const untouched = sent.length;
  expect(
    await conversationCommand(accepted, renameCommand(session, "two\nlines")),
  ).toEqual({ kind: "refused", code: "invalid" });
  expect(sent.length).toBe(untouched);
});
it("a refusal is a toast and reads nothing; an unknown outcome stays with its row until the lists are read again", () => {
  expect(settleRow("rename", { kind: "accepted" })).toEqual({ reread: true });
  expect(settleRow("archive", { kind: "refused", code: "stale" })).toEqual({
    refusal: {
      text: "Failed to archive.",
      code: "stale",
    },
    reread: false,
  });
  expect(
    settleRow("unarchive", { kind: "unknown", code: "unavailable" }),
  ).toEqual({
    row: { unknown: { action: "unarchive", code: "unavailable" } },
    reread: true,
  });
});
const row = (
  props: Partial<Parameters<typeof ConversationRow>[0]> & {
    chat: ChatSummary;
  },
  locale: "en" | "zh" = "en",
) =>
  renderToStaticMarkup(
    <LocaleProvider initial={locale}>
      <ConversationRow
        selected={false}
        onOpen={() => {}}
        onRename={() => {}}
        onArchive={() => {}}
        {...props}
      />
    </LocaleProvider>,
  );
it("summarizes observed prompts without rewriting a manual name or a command target", () => {
  const prompt = "请帮我重构工作流执行器。注意保留原来的行为。";
  const english =
    "Could you please fix the branch menu? Keep keyboard support.";
  expect(conversationTitle(prompt, prompt)).toBe("重构工作流执行器");
  expect(conversationTitle(english, english)).toBe("fix the branch menu");
  expect(conversationTitle(english, prompt)).toBe(english);
  expect(conversationTitle(english)).toBe(english);
  expect(conversationTitle("Please fix", "Please fix the menu")).toBe(
    "Please fix",
  );
  const html = row(
    {
      chat: chat(prompt),
      displayTitle: conversationTitle(prompt, prompt),
      favorite: true,
      waiting: true,
      onFavorite() {},
    },
    "zh",
  );
  expect(html).toContain('class="session-title">重构工作流执行器<');
  expect(html).toContain(`title="${prompt}"`);
  expect(html).toContain(`aria-label="重命名“${prompt}”"`);
  expect(html).toContain('aria-label="等待你做出决定"');
  expect(html).toContain('aria-label="取消收藏"');
});
it("a history row offers rename and archive by name, and shows them disabled with their reason when no owner can take them", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 10, 12));
  const listed = chat("Train the model");
  const html = row({ chat: listed });
  expect(html).toContain('<div class="conversation-row has-actions">');
  expect(html).toMatch(
    /<button type="button" class="session-action" title="Rename" aria-label="Rename Train the model">/,
  );
  expect(html).toMatch(
    /<button type="button" class="session-action" title="Archive" aria-label="Archive Train the model">/,
  );
  expect(html).not.toContain("disabled");
  expect(html).not.toContain("session-note");
  // The row itself is still the button that opens the conversation.
  expect(html).toMatch(
    /<button type="button" class="session-item" title="Train the model">/,
  );
  const reason =
    "Rename and archive need the execution service; it starts with your next Send.";
  const stopped = row({ chat: listed, unavailable: reason });
  expect(stopped.match(/class="session-action" disabled=""/g)).toHaveLength(2);
  expect(stopped.match(new RegExp(`title="${reason}"`, "g"))).toHaveLength(2);
  // A request in flight locks the row's actions and shows an inline spinner without shifting rows.
  const renaming = row({ chat: listed, row: { pending: "rename" } });
  expect(renaming).toContain('class="conversation-row has-actions pending"');
  expect(renaming.match(/class="session-action" disabled=""/g)).toHaveLength(2);
  expect(renaming).toContain(
    '<span class="session-pending-mark" role="status"><span class="working-spin" aria-hidden="true"></span><span class="visually-hidden">Renaming…</span></span>',
  );
  expect(renaming).not.toContain("session-note");
  // An unknown outcome stays with the row and promises no retry.
  const unknown = row({
    chat: listed,
    row: { unknown: { action: "archive", code: "unavailable" } },
  });
  expect(unknown).toContain(
    '<p class="session-note" role="alert">Archive unconfirmed.</p>',
  );
  expect(unknown).not.toContain("disabled");
  // An archived conversation offers only its way back; a live one nothing.
  const archived = row({
    chat: { ...listed, archived: true },
    onRename: undefined,
  });
  expect(archived).toContain('aria-label="Unarchive Train the model"');
  expect(archived).not.toContain("Rename");
  const live = row({
    chat: { ...listed, status: "running" },
    onRename: undefined,
    onArchive: undefined,
  });
  expect(live).toContain('<div class="conversation-row">');
  expect(live).not.toContain("session-action");
  const zh = row({ chat: listed, row: { pending: "archive" } }, "zh");
  expect(zh).toContain('aria-label="重命名“Train the model”"');
  expect(zh).toContain("正在归档…");
});
it("a readiness change disables only history controls without inserting text between the filter and rows", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 10, 12));
  const chats = [
    chat("Live reply", { status: "running" }),
    chat("Done today"),
    chat("Admitted reply", { status: "starting" }),
    chat("Broke yesterday", {
      status: "failed",
      updatedAt: new Date(2026, 10, 9, 22).getTime(),
    }),
  ];
  const sidebar = (actionsUnavailable?: string) =>
    renderToStaticMarkup(
      <TaskSidebar
        client={new ServiceClient(transport())}
        taskId={null}
        scope={null}
        runs={[]}
        canCancel={false}
        canceling={new Set()}
        onCancel={() => {}}
        onTask={() => {}}
        onScope={() => {}}
        chats={chats}
        conversationId={chats[1].id}
        actionsUnavailable={actionsUnavailable}
      />,
    );
  const [above, history] = sidebar().split("Conversation history");
  // Running rows stay inside Conversation history, never floating above its heading.
  expect(above).not.toContain("Admitted reply");
  expect(above).not.toContain("Live reply");
  const admitted = history.match(
    /<button\b[^>]* title="Admitted reply"[^>]*>.*?<\/button>/gs,
  );
  expect(admitted).toHaveLength(1);
  expect(admitted?.[0]).toContain('class="session-item running"');
  expect(admitted?.[0]).toContain(
    'status-dot live history-activity-mark" role="img" aria-label="Working"',
  );
  expect(admitted?.[0]).not.toMatch(/session-sub|>starting</);
  expect(history.indexOf('title="Admitted reply"')).toBeLessThan(
    history.indexOf('title="Done today"'),
  );
  expect(history.match(/aria-label="Rename /g)).toHaveLength(2);
  expect(history.match(/aria-label="Archive /g)).toHaveLength(2);
  // The archived view is one press away and reads nothing until opened.
  expect(history).toContain(
    '<button type="button" class="lp-section-action" aria-pressed="false" title="Show archived" aria-label="Show archived">',
  );
  expect(history).not.toContain("Back to history");
  const reason = "Renaming and archiving are unavailable on this connection.";
  const unready = sidebar(reason).split("Conversation history")[1];
  expect(unready.replace(/<[^>]+>/g, "")).toBe(history.replace(/<[^>]+>/g, ""));
  expect(unready.match(/class="session-action" disabled=""/g)).toHaveLength(4);
  expect(unready.split(`aria-description="${reason}"`)).toHaveLength(5);
});
it("the archived view lists what was read, and a failed read is never an empty list", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 10, 12));
  type List = ReturnType<typeof useConversationHistory>;
  const list = (over: Partial<List>): List => ({
    entries: undefined,
    error: undefined,
    loading: false,
    loadingMore: false,
    hasMore: false,
    loadMore: () => {},
    refresh: () => {},
    nudge: () => {},
    ...over,
  });
  const view = (over: Partial<List>, unavailable = "") =>
    renderToStaticMarkup(
      <ArchivedList
        list={list(over)}
        onBack={() => {}}
        row={(entry) => (
          <ConversationRow
            key={entry.id}
            chat={entry}
            selected={false}
            onOpen={() => {}}
            unavailable={unavailable}
            onArchive={() => {}}
          />
        )}
      />,
    );
  const old = chat("Old migration notes", { archived: true });
  const read = view({ entries: [old] });
  expect(read).toContain("Back to history");
  expect(read).toContain('aria-label="Filter archived conversations"');
  expect(read).toContain('aria-label="Unarchive Old migration notes"');
  expect(read).not.toContain("Rename");
  expect(read).not.toContain("No archived conversations.");
  expect(view({ entries: [] })).toContain("No archived conversations.");
  expect(view({ loading: true })).toContain("Reading archived conversations…");
  expect(view({ loading: true })).not.toContain("No archived conversations.");
  // Unreadable: said so, and never shown as empty.
  const failed = view({ error: "unavailable" });
  expect(failed).toContain("Failed to load archived conversations.");
  expect(failed).not.toContain("No archived conversations.");
  expect(failed).toContain(">Refresh</button>");
  // Rows read before a failed re-read stay, beside the statement.
  const stale = view({ entries: [old], error: "unavailable" });
  expect(stale).toContain("Old migration notes");
  expect(stale).toContain("Failed to load archived conversations.");
  // Stopped: only Unarchive changes, not the list's visible text.
  const reason =
    "Rename and archive need the execution service; it starts with your next Send.";
  const stopped = view({ entries: [old] }, reason);
  expect(stopped.replace(/<[^>]+>/g, "")).toBe(read.replace(/<[^>]+>/g, ""));
  expect(stopped).toContain(`aria-description="${reason}"`);
  expect(stopped).toContain('class="session-action" disabled=""');
});
it("the archived view appends its older pages on request, one read at a time, and never pages back", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 10, 12));
  type List = ReturnType<typeof useConversationHistory>;
  const loadMore = vi.fn();
  const base: List = {
    entries: [],
    error: undefined,
    loading: false,
    loadingMore: false,
    hasMore: false,
    loadMore,
    refresh: () => {},
    nudge: () => {},
  };
  const props = (over: Partial<List>) => ({
    list: { ...base, ...over },
    onBack: () => {},
    row: (entry: ChatSummary) => (
      <ConversationRow
        key={entry.id}
        chat={entry}
        selected={false}
        onOpen={() => {}}
      />
    ),
  });
  const html = (over: Partial<List>) =>
    renderToStaticMarkup(<ArchivedList {...props(over)} />);
  // Only a page still to read offers a control; it is the one that appends.
  expect(html({ hasMore: false })).not.toContain("Older conversations");
  expect(html({ hasMore: true })).toContain("Older conversations");
  expect(html({ hasMore: true })).not.toContain("Loading older conversations");
  for (const over of [{}, { hasMore: true }] as Partial<List>[])
    expect(html(over)).not.toMatch(/Newer conversations|Latest conversations/);
  // While the page is read, the control waits and one line says so.
  const busy = html({ hasMore: true, loadingMore: true });
  expect(busy).toMatch(
    /<button type="button" disabled="">Older conversations<\/button>/,
  );
  expect(busy).toMatch(
    /<p class="quiet-loading" role="status"><span class="working-spin" aria-hidden="true"><\/span><span class="visually-hidden">Loading older conversations…<\/span><\/p>/,
  );
  // The control asks the list for its next page, nothing else.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  vi.stubGlobal("document", { documentElement: {}, title: "" });
  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement,
  );
  let tree!: ReactNode;
  const Probe = () => {
    // Called as a component, so its own hooks run inside the probe's render.
    tree = ArchivedList(props({ hasMore: true }));
    return null;
  };
  const find = (node: ReactNode): (() => void) | undefined => {
    for (const child of Children.toArray(node)) {
      if (!isValidElement<{ children?: ReactNode; onClick?(): void }>(child))
        continue;
      if (
        child.type === "button" &&
        child.props.children === "Older conversations"
      )
        return child.props.onClick;
      const inner = find(child.props.children);
      if (inner) return inner;
    }
    return undefined;
  };
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      ),
    );
  } finally {
    await act(async () => root.unmount());
  }
  const older = find(tree);
  expect(older).toBeTypeOf("function");
  older?.();
  expect(loadMore).toHaveBeenCalledTimes(1);
});
