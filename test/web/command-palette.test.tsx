import {
  act,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ChatSummary,
  WorkbenchRead,
} from "../../src/service/contracts/workbench.ts";
import { useAppPalette } from "../../web/src/app/use-app-palette";
import {
  formatShortcutHint,
  isApplePlatform,
  isComposingEvent,
  isPostCompositionEnter,
} from "../../web/src/app/use-app-shortcuts";
import {
  CommandPalette,
  type PaletteAction,
  type PaletteTab,
} from "../../web/src/components/workspace/CommandPalette";
import { ChatSearchBar } from "../../web/src/components/workspace/chat/ChatSearchBar";
import { useChatTools } from "../../web/src/components/workspace/chat/use-chat-tools";
import { LocaleProvider } from "../../web/src/i18n/locale";
import {
  chooseTheme,
  currentTheme,
  subscribeTheme,
} from "../../web/src/layout/theme";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function headlessRoot() {
  vi.stubGlobal("HTMLElement", class FakeElement {});
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal("document", {
    documentElement: { dataset: {} },
    title: "",
    activeElement: null,
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  return createRoot(container as unknown as HTMLElement);
}

function elementsWhere(
  node: ReactNode,
  match: (element: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node))
    return node.flatMap((child) => elementsWhere(child, match));
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [
    ...(match(node) ? [node] : []),
    ...elementsWhere(node.props.children as ReactNode, match),
  ];
}

function stubClient() {
  return {
    workbenchRead: vi.fn(async () => ({
      kind: "ok" as const,
      value: {
        kind: "conversation-search" as const,
        hits: [],
        scanned: 0,
        truncated: false,
        next: null,
      },
    })),
  };
}

function sampleChat(id: string, title: string): ChatSummary {
  return {
    id,
    title,
    leaf: null,
    status: "completed",
    updatedAt: 2,
    origin: "webui",
  };
}

it("formats shortcut hints by platform without exposing Mod literals or leaking host UA", () => {
  vi.stubGlobal("navigator", {
    platform: "MacIntel",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
  });
  expect(isApplePlatform()).toBe(true);
  expect(isApplePlatform("MacIntel")).toBe(true);
  expect(isApplePlatform("", "Mozilla/5.0 (iPhone)")).toBe(true);
  expect(isApplePlatform("")).toBe(false);
  expect(isApplePlatform("Linux x86_64")).toBe(false);
  expect(isApplePlatform("Win32")).toBe(false);

  expect(formatShortcutHint("Mod+B", true)).toBe("⌘B");
  expect(formatShortcutHint("Mod+Shift+B", true)).toBe("⇧⌘B");
  expect(formatShortcutHint("Mod+Shift+O", true)).toBe("⇧⌘O");
  expect(formatShortcutHint("Alt+N", true)).toBe("⌥N");

  expect(formatShortcutHint("Mod+B", false)).toBe("Ctrl+B");
  expect(formatShortcutHint("Mod+Shift+B", false)).toBe("Ctrl+Shift+B");
  expect(formatShortcutHint("Mod+Shift+O", false)).toBe("Ctrl+Shift+O");
  expect(formatShortcutHint("Alt+N", false)).toBe("Alt+N");

  vi.stubGlobal("navigator", undefined);
  expect(isApplePlatform()).toBe(false);
  expect(formatShortcutHint("Mod+B")).toBe("Ctrl+B");
});

it("useAppPalette gates chat actions, closes drawers, localizes shortcut hints, and preserves stable callbacks", async () => {
  vi.stubGlobal("navigator", {
    platform: "MacIntel",
    userAgent: "Mozilla/5.0 (Macintosh)",
  });
  const onCloseDrawer = vi.fn();
  const selectChat = vi.fn();
  const openFolderPicker = vi.fn();
  const onTogglePanel = vi.fn();
  const onRefresh = vi.fn();
  let state!: ReturnType<typeof useAppPalette>;

  function Probe({
    canSearchChat,
    canExportChat,
  }: {
    canSearchChat: boolean;
    canExportChat: boolean;
  }) {
    state = useAppPalette({
      canSearchChat,
      canExportChat,
      canChooseFolder: true,
      selectChat,
      openFolderPicker,
      onTogglePanel,
      onRefresh,
      onCloseDrawer,
    });
    return null;
  }

  const root = headlessRoot();
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe canSearchChat={false} canExportChat={false} />
        </LocaleProvider>,
      ),
    );
    const firstRefs = {
      openPalette: state.openPalette,
      openMessageSearch: state.openMessageSearch,
      openChatSearch: state.openChatSearch,
      exportChatMarkdown: state.exportChatMarkdown,
      setPaletteTab: state.setPaletteTab,
      closePalette: state.closePalette,
    };
    const idsEmpty = state.paletteActions.map((a) => a.id);
    expect(idsEmpty).not.toContain("find-in-chat");
    expect(idsEmpty).not.toContain("export-markdown");
    expect(
      state.paletteActions.find((a) => a.id === "search-messages")?.switchTab,
    ).toBe("messages");
    expect(state.paletteActions.find((a) => a.id === "new-chat")?.hint).toBe(
      "⇧⌘O",
    );
    expect(state.paletteActions.find((a) => a.id === "toggle-left")?.hint).toBe(
      "⌘B",
    );
    expect(
      state.paletteActions.find((a) => a.id === "toggle-right")?.hint,
    ).toBe("⇧⌘B");
    for (const action of state.paletteActions) {
      expect(action.hint ?? "").not.toContain("Mod+");
    }

    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe canSearchChat={true} canExportChat={false} />
        </LocaleProvider>,
      ),
    );
    expect(state.paletteActions.map((a) => a.id)).toContain("find-in-chat");
    expect(state.paletteActions.map((a) => a.id)).not.toContain(
      "export-markdown",
    );

    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe canSearchChat={true} canExportChat={true} />
        </LocaleProvider>,
      ),
    );
    expect(state.paletteActions.slice(0, 2).map((a) => a.id)).toEqual([
      "find-in-chat",
      "export-markdown",
    ]);

    // Stable callback identities across re-renders (preserves MemoAppSidebar).
    expect(state.openPalette).toBe(firstRefs.openPalette);
    expect(state.openMessageSearch).toBe(firstRefs.openMessageSearch);
    expect(state.openChatSearch).toBe(firstRefs.openChatSearch);
    expect(state.exportChatMarkdown).toBe(firstRefs.exportChatMarkdown);
    expect(state.setPaletteTab).toBe(firstRefs.setPaletteTab);
    expect(state.closePalette).toBe(firstRefs.closePalette);

    // Every drawer-crossing action closes mobile drawers.
    await act(async () => state.openMessageSearch());
    expect(state.palette).toEqual({ open: true, tab: "messages" });
    await act(async () => state.setPaletteTab("all"));
    expect(state.palette).toEqual({ open: true, tab: "all" });
    await act(async () => state.openPalette());
    expect(state.palette).toEqual({ open: true, tab: "all" });
    await act(async () => state.openChatSearch());
    expect(state.chatSearchRequest).toBe(1);
    await act(async () => state.exportChatMarkdown());
    expect(state.chatExportRequest).toBe(1);
    expect(onCloseDrawer).toHaveBeenCalledTimes(4);

    // setPaletteTab is a no-op once closed.
    await act(async () => state.closePalette());
    await act(async () => state.setPaletteTab("messages"));
    expect(state.palette).toEqual({ open: false, tab: "all" });
  } finally {
    await act(async () => root.unmount());
  }
});

it("switchTab actions keep the palette open, switch to Messages even after returning from Messages, and clear command filter text", async () => {
  const client = stubClient();
  const onClose = vi.fn();
  const actions: PaletteAction[] = [
    {
      id: "search-messages",
      label: "Search all messages",
      switchTab: "messages",
    },
    { id: "refresh", label: "Refresh status", run: vi.fn() },
  ];
  let tree!: ReactNode;
  let currentTab: PaletteTab = "all";

  function Harness({ startTab }: { startTab: PaletteTab }) {
    const [tab, setTab] = useState<PaletteTab>(startTab);
    currentTab = tab;
    tree = CommandPalette({
      tab,
      onTabChange: setTab,
      client,
      actions,
      onSelectConversation: vi.fn(),
      onSelectMessageHit: vi.fn(),
      onClose,
    });
    return null;
  }

  const root = headlessRoot();
  try {
    // 1. Open on All, type a command filter, click Search all messages -> switches to Messages and clears query.
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Harness startTab="all" />
        </LocaleProvider>,
      ),
    );
    const getInput = () => elementsWhere(tree, (el) => el.type === "input")[0];
    const getOptions = () =>
      elementsWhere(tree, (el) => el.props.role === "option");
    const getTabs = () => elementsWhere(tree, (el) => el.props.role === "tab");

    await act(async () => {
      const onChange = getInput()?.props.onChange as (event: {
        target: { value: string };
      }) => void;
      onChange({ target: { value: "search" } });
    });
    expect(getInput()?.props.value).toBe("search");
    expect(getOptions()).toHaveLength(1);

    await act(async () => {
      const onClick = getOptions()[0]?.props.onClick as () => void;
      onClick();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(currentTab).toBe("messages");
    expect(getInput()?.props.value).toBe("");
    expect(
      getTabs().find((tab) => tab.props.children === "Messages")?.props[
        "aria-selected"
      ],
    ).toBe(true);

    // 2. Manual tab switch from Messages -> All preserves typed query.
    await act(async () => {
      const onChange = getInput()?.props.onChange as (event: {
        target: { value: string };
      }) => void;
      onChange({ target: { value: "authToken" } });
    });
    await act(async () => {
      const allTab = getTabs().find((tab) => tab.props.children === "All");
      if (!allTab) throw new Error("expected All tab");
      (allTab.props.onClick as () => void)();
    });
    expect(currentTab).toBe("all");
    expect(getInput()?.props.value).toBe("authToken");

    // 3. Clearing filter and pressing Enter on Search all messages after returning from Messages still switches back.
    await act(async () => {
      const onChange = getInput()?.props.onChange as (event: {
        target: { value: string };
      }) => void;
      onChange({ target: { value: "" } });
    });
    const getDialog = () =>
      elementsWhere(tree, (el) => el.props.role === "dialog")[0];
    const key = (name: string, target: unknown = {}) => ({
      key: name,
      target,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    const inputKey = getInput().props.onKeyDown as (event: unknown) => void;
    const dialogKey = getDialog().props.onKeyDown as (event: unknown) => void;
    const enterOnClose = key("Enter", { tagName: "BUTTON" });
    await act(async () => dialogKey(enterOnClose));
    expect(enterOnClose.preventDefault).not.toHaveBeenCalled();
    expect(currentTab).toBe("all");
    expect(getInput().props.role).toBe("combobox");
    expect(getInput().props["aria-controls"]).toBe(
      elementsWhere(tree, (el) => el.props.role === "listbox")[0].props.id,
    );
    expect(getOptions().every((el) => el.props.tabIndex === -1)).toBe(true);
    await act(async () => inputKey(key("ArrowUp")));
    expect(getInput().props["aria-activedescendant"]).toBe(
      getOptions()[1].props.id,
    );
    expect(getOptions()[1].props["aria-selected"]).toBe(true);
    await act(async () => {
      (getInput().props.onKeyDown as typeof inputKey)(key("ArrowDown"));
    });
    expect(getInput().props["aria-activedescendant"]).toBe(
      getOptions()[0].props.id,
    );
    await act(async () => {
      (getInput().props.onKeyDown as typeof inputKey)(key("Enter"));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(currentTab).toBe("messages");
    expect(getInput().props["aria-activedescendant"]).toBeUndefined();

    // 4. Tab walks the dialog; only the tablist arrows switch scope.
    await act(async () => {
      const onChange = getInput()?.props.onChange as (event: {
        target: { value: string };
      }) => void;
      onChange({ target: { value: "keepMe" } });
    });
    const buttons = getTabs().map(({ props }) => ({
      tabIndex: props.tabIndex,
      focus: vi.fn(),
      click: props.onClick,
      getClientRects: () => [{}],
      closest: () => null,
    }));
    expect(buttons.map((item) => item.tabIndex)).toEqual([-1, -1, 0]);
    const input = { ...buttons[2], focus: vi.fn() };
    const close = { ...input, focus: vi.fn() };
    const panel = { querySelectorAll: () => [input, close, ...buttons] };
    const forward = { ...key("Tab", input), currentTarget: panel };
    dialogKey(forward);
    expect(forward.preventDefault).not.toHaveBeenCalled();
    dialogKey({ ...key("Tab", buttons[2]), currentTarget: panel });
    expect(input.focus).toHaveBeenCalledOnce();
    dialogKey({ ...forward, shiftKey: true });
    expect(buttons[2].focus).toHaveBeenCalledOnce();
    expect(currentTab).toBe("messages");
    const arrow = {
      ...key("ArrowRight"),
      currentTarget: Object.assign(buttons[2], {
        parentElement: { querySelectorAll: () => buttons },
      }),
    };
    await act(async () => {
      (getTabs()[2].props.onKeyDown as typeof inputKey)(arrow);
    });
    expect(buttons[0].focus).toHaveBeenCalledOnce();
    expect(currentTab).toBe("all");
    expect(getInput()?.props.value).toBe("keepMe");
    const [results] = elementsWhere(tree, (el) => el.props.role === "tabpanel");
    expect(results.props["aria-labelledby"]).toBe(getTabs()[0].props.id);
    expect(getTabs()[0].props["aria-controls"]).toBe(results.props.id);
  } finally {
    await act(async () => root.unmount());
  }
});

it("renders localized section headings on the All tab while keeping option indices contiguous", () => {
  const client = stubClient();
  const actions: PaletteAction[] = [
    { id: "toggle-left", label: "Toggle nav", hint: "⌘B", run: () => {} },
  ];
  const conversations = [
    sampleChat("c1", "First chat"),
    sampleChat("c2", "Second chat"),
  ];
  const projects = [
    { path: "/work/current", current: true },
    { path: "/work/other", current: false },
  ];

  const htmlEn = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <CommandPalette
        initialTab="all"
        client={client}
        actions={actions}
        conversations={conversations}
        projects={projects}
        onSelectConversation={() => {}}
        onSelectProject={() => {}}
        onSelectMessageHit={() => {}}
        onClose={() => {}}
      />
    </LocaleProvider>,
  );
  expect(htmlEn).toContain(
    '<div class="cmd-palette-group" role="presentation">Actions</div>',
  );
  expect(htmlEn).toContain(
    '<div class="cmd-palette-group" role="presentation">Conversations</div>',
  );
  expect(htmlEn).toContain(
    '<div class="cmd-palette-group" role="presentation">Projects</div>',
  );
  expect(htmlEn).not.toContain(
    '<div class="cmd-palette-group" role="presentation">Files</div>',
  );
  expect(htmlEn).toContain('<kbd class="cmd-palette-kbd">⌘B</kbd>');
  const indices = [...htmlEn.matchAll(/data-palette-index="(\d+)"/g)].map((m) =>
    Number(m[1]),
  );
  expect(indices).toEqual([0, 1, 2, 3]);

  const htmlZh = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <CommandPalette
        initialTab="all"
        client={client}
        actions={actions}
        conversations={conversations}
        projects={projects}
        onSelectConversation={() => {}}
        onSelectProject={() => {}}
        onSelectMessageHit={() => {}}
        onClose={() => {}}
      />
    </LocaleProvider>,
  );
  expect(htmlZh).toContain(
    '<div class="cmd-palette-group" role="presentation">操作</div>',
  );
  expect(htmlZh).toContain(
    '<div class="cmd-palette-group" role="presentation">对话</div>',
  );
  expect(htmlZh).toContain(
    '<div class="cmd-palette-group" role="presentation">项目</div>',
  );

  // Single-category tabs omit group headings.
  const htmlMessages = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <CommandPalette
        initialTab="messages"
        client={client}
        actions={actions}
        conversations={conversations}
        onSelectConversation={() => {}}
        onSelectMessageHit={() => {}}
        onClose={() => {}}
      />
    </LocaleProvider>,
  );
  expect(htmlMessages).not.toContain("cmd-palette-group");
});

it("restores focus on palette close only when the opener is visible and not hidden or inert", async () => {
  const client = stubClient();
  class FakeHTMLElement {
    isConnected = true;
    hiddenOrInert = false;
    rects: number[] = [1];
    focus = vi.fn();
    closest(selector: string) {
      return this.hiddenOrInert && selector.includes("[inert]") ? this : null;
    }
    getClientRects() {
      return this.rects;
    }
  }

  const runCase = async (configure: (el: FakeHTMLElement) => void) => {
    const opener = new FakeHTMLElement();
    const root = headlessRoot();
    vi.stubGlobal("HTMLElement", FakeHTMLElement);
    vi.stubGlobal("document", {
      documentElement: { dataset: {} },
      title: "",
      activeElement: opener,
    });
    function MountedPalette() {
      CommandPalette({
        initialTab: "all",
        client,
        onSelectConversation: () => {},
        onSelectMessageHit: () => {},
        onClose: () => {},
      });
      return null;
    }
    try {
      await act(async () =>
        root.render(
          <LocaleProvider initial="en">
            <MountedPalette />
          </LocaleProvider>,
        ),
      );
      configure(opener);
      await act(async () =>
        root.render(<LocaleProvider initial="en">{null}</LocaleProvider>),
      );
    } finally {
      await act(async () => root.unmount());
    }
    return opener.focus;
  };

  // Visible opener receives focus back.
  expect(await runCase(() => {})).toHaveBeenCalledWith({ preventScroll: true });
  // Opener inside a collapsed drawer ([inert]) or details sheet ([hidden]) is skipped.
  expect(
    await runCase((el) => {
      el.hiddenOrInert = true;
    }),
  ).not.toHaveBeenCalled();
  // Opener with empty client rects (display: none) is skipped.
  expect(
    await runCase((el) => {
      el.rects = [];
    }),
  ).not.toHaveBeenCalled();
});

it("ChatSearchBar refocuses and selects its input when focusRequest increments while already open", async () => {
  const client = stubClient();
  const focus = vi.fn();
  const select = vi.fn();
  let tree!: ReactNode;

  function Probe({ focusRequest }: { focusRequest: number }) {
    tree = ChatSearchBar({
      client,
      conversationId: "c1",
      leaf: null,
      focusRequest,
      onSelectHit: vi.fn(),
      onClose: vi.fn(),
    });
    return null;
  }

  const root = headlessRoot();
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe focusRequest={1} />
        </LocaleProvider>,
      ),
    );
    const input = elementsWhere(tree, (el) => el.type === "input")[0];
    const refObj = input?.props.ref as {
      current: { focus: typeof focus; select: typeof select } | null;
    };
    refObj.current = { focus, select };

    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe focusRequest={2} />
        </LocaleProvider>,
      ),
    );
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(select).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("useChatTools ignores searchRequest and exportRequest while on centerEntry or empty history", async () => {
  const client = stubClient();
  const alive = { current: true };
  let tools!: ReturnType<typeof useChatTools>;

  function Probe({
    centerEntry,
    count,
    searchRequest,
    exportRequest,
  }: {
    centerEntry: boolean;
    count: number;
    searchRequest: number;
    exportRequest: number;
  }) {
    tools = useChatTools({
      id: "c1",
      branch: null,
      available: true,
      centerEntry,
      hidden: false,
      alive,
      reader: client,
      count,
      turns: [],
      searchRequest,
      exportRequest,
      showFrom: () => {},
      setJump: () => {},
    });
    return null;
  }

  const root = headlessRoot();
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe
            centerEntry={true}
            count={0}
            searchRequest={0}
            exportRequest={0}
          />
        </LocaleProvider>,
      ),
    );
    expect(tools.searchOpen).toBe(false);

    // On centerEntry (e.g. unsent new conversation with a draft), requests stay ignored.
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe
            centerEntry={true}
            count={0}
            searchRequest={1}
            exportRequest={1}
          />
        </LocaleProvider>,
      ),
    );
    expect(tools.searchOpen).toBe(false);
    expect(tools.exportingMd).toBe(false);
    expect(client.workbenchRead).not.toHaveBeenCalled();

    // Once history exists (centerEntry: false), searchRequest opens the search bar.
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe
            centerEntry={false}
            count={1}
            searchRequest={2}
            exportRequest={1}
          />
        </LocaleProvider>,
      ),
    );
    expect(tools.searchOpen).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps Search older conversations keyboard-reachable as a palette option and opens the shortcuts cheat sheet", async () => {
  const client = {
    workbenchRead: vi.fn(async () => ({
      kind: "ok" as const,
      value: {
        kind: "conversation-search" as const,
        hits: [
          {
            conversationId: "c1",
            title: "Older hit",
            updatedAt: 10,
            leaf: null,
            turnId: "t1",
            ordinal: 0,
            role: "assistant" as const,
            snippet: "matched needle",
            matchStart: 8,
            matchEnd: 14,
          },
        ],
        scanned: 1,
        truncated: true,
        next: { id: "c1", updatedAt: 10 },
      },
    })),
  };
  const onClose = vi.fn();
  const actions: PaletteAction[] = [
    { id: "shortcuts", label: "Keyboard shortcuts", showShortcuts: true },
  ];
  let tree!: ReactNode;
  function Harness({ tab }: { tab: PaletteTab }) {
    tree = CommandPalette({
      initialTab: tab,
      client,
      actions,
      onSelectConversation: vi.fn(),
      onSelectMessageHit: vi.fn(),
      onClose,
    });
    return null;
  }

  vi.useFakeTimers();
  const root = headlessRoot();
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Harness tab="messages" />
        </LocaleProvider>,
      ),
    );
    const input = elementsWhere(tree, (el) => el.type === "input")[0];
    expect(input).toBeDefined();
    await act(async () => {
      const onChange = input?.props.onChange as (event: {
        target: { value: string };
      }) => void;
      onChange({ target: { value: "needle" } });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    const options = elementsWhere(tree, (el) => el.props.role === "option");
    expect(options).toHaveLength(2);
    expect(
      elementsWhere(
        options[1],
        (el) => el.props.className === "cmd-palette-title",
      )[0]?.props.children,
    ).toBe("Search older conversations");

    // Shortcuts cheat sheet opens inline without closing the palette, and Escape returns to the list.
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Harness key="shortcuts" tab="all" />
        </LocaleProvider>,
      ),
    );
    const shortcutOpt = elementsWhere(
      tree,
      (el) => el.props.role === "option",
    )[0];
    expect(shortcutOpt).toBeDefined();
    await act(async () => {
      const onClick = shortcutOpt?.props.onClick as () => void;
      onClick();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(
      elementsWhere(
        tree,
        (el) => el.props.className === "cmd-palette-shortcuts",
      ),
    ).toHaveLength(1);
    const dialog = elementsWhere(tree, (el) => el.props.role === "dialog")[0];
    expect(dialog).toBeDefined();
    await act(async () => {
      const onKeyDown = dialog?.props.onKeyDown as (event: {
        key: string;
        preventDefault(): void;
        stopPropagation(): void;
      }) => void;
      onKeyDown({
        key: "Escape",
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(
      elementsWhere(
        tree,
        (el) => el.props.className === "cmd-palette-shortcuts",
      ),
    ).toHaveLength(0);
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
  }
});

it("notifies theme subscribers when chooseTheme updates the applied theme externally", () => {
  const dataset: Record<string, string | undefined> = {};
  vi.stubGlobal("document", {
    documentElement: { dataset },
    querySelectorAll: () => [],
  });
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: vi.fn(),
    removeItem: vi.fn(),
  });
  const onChange = vi.fn();
  const stop = subscribeTheme(onChange);
  try {
    chooseTheme("dark");
    expect(currentTheme()).toBe("dark");
    expect(onChange).toHaveBeenCalledTimes(1);
    chooseTheme("system");
    expect(currentTheme()).toBe("system");
    expect(onChange).toHaveBeenCalledTimes(2);
  } finally {
    stop();
  }
});

it("syncs ChatSearchBar query and active index on external jumps without resetting back to hits[0]", async () => {
  const hitsA = [
    {
      conversationId: "c1",
      title: "Chat",
      updatedAt: 1,
      leaf: null,
      turnId: "t1",
      ordinal: 0,
      role: "assistant" as const,
      snippet: "alpha hit",
      matchStart: 0,
      matchEnd: 5,
    },
  ];
  const hitsB = [
    {
      conversationId: "c1",
      title: "Chat",
      updatedAt: 2,
      leaf: null,
      turnId: "t2",
      ordinal: 1,
      role: "assistant" as const,
      snippet: "beta one",
      matchStart: 0,
      matchEnd: 4,
    },
    {
      conversationId: "c1",
      title: "Chat",
      updatedAt: 3,
      leaf: null,
      turnId: "t3",
      ordinal: 2,
      role: "assistant" as const,
      snippet: "beta two",
      matchStart: 0,
      matchEnd: 4,
    },
  ];
  const client = {
    workbenchRead: vi.fn(async (req: WorkbenchRead) => ({
      kind: "ok" as const,
      value: {
        kind: "conversation-search" as const,
        hits:
          req.kind === "conversation-search" && req.query === "beta"
            ? hitsB
            : hitsA,
        scanned: 2,
        truncated: false,
        next: null,
      },
    })),
  };
  const onSelectHit = vi.fn();
  let tree!: ReactNode;
  function Harness({
    externalJump,
  }: {
    externalJump: {
      ticket: number;
      query: string;
      hit: (typeof hitsB)[0];
    } | null;
  }) {
    tree = ChatSearchBar({
      client,
      conversationId: "c1",
      leaf: null,
      initialQuery: "alpha",
      externalJump,
      onSelectHit,
      onClose: () => {},
    });
    return null;
  }

  vi.useFakeTimers();
  const root = headlessRoot();
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Harness externalJump={null} />
        </LocaleProvider>,
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(onSelectHit).toHaveBeenCalledTimes(1);
    onSelectHit.mockClear();

    // Jump from CommandPalette to the 2nd hit of query "beta" while already open on "alpha".
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Harness externalJump={{ ticket: 1, query: "beta", hit: hitsB[1] }} />
        </LocaleProvider>,
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    const input = elementsWhere(
      tree,
      (el) => el.type === "input" && el.props.type === "search",
    )[0];
    expect(input?.props.value).toBe("beta");
    const count = elementsWhere(
      tree,
      (el) => el.props.className === "chat-search-count",
    )[0];
    expect(count?.props.children).toBe("2 / 2");
    // Must not override the external jump with hits[0].
    expect(onSelectHit).not.toHaveBeenCalled();

    // Jump again to the 1st hit of the same query "beta" with a new ticket.
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Harness externalJump={{ ticket: 2, query: "beta", hit: hitsB[0] }} />
        </LocaleProvider>,
      ),
    );
    const updatedCount = elementsWhere(
      tree,
      (el) => el.props.className === "chat-search-count",
    )[0];
    expect(updatedCount?.props.children).toBe("1 / 2");

    // If a same-query external jump arrives after a failed/empty response, it
    // still triggers a fresh fetch via searchNonce instead of stalling.
    client.workbenchRead.mockResolvedValueOnce({
      kind: "ok" as const,
      value: {
        kind: "conversation-search" as const,
        hits: [],
        scanned: 0,
        truncated: false,
        next: null,
      },
    });
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Harness
            externalJump={{ ticket: 3, query: "gamma", hit: hitsB[1] }}
          />
        </LocaleProvider>,
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    client.workbenchRead.mockResolvedValueOnce({
      kind: "ok" as const,
      value: {
        kind: "conversation-search" as const,
        hits: hitsB,
        scanned: 2,
        truncated: false,
        next: null,
      },
    });
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Harness
            externalJump={{ ticket: 4, query: "gamma", hit: hitsB[1] }}
          />
        </LocaleProvider>,
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    const recoveredCount = elementsWhere(
      tree,
      (el) => el.props.className === "chat-search-count",
    )[0];
    expect(recoveredCount?.props.children).toBe("2 / 2");
    expect(onSelectHit).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
  }
});

it("seeds CommandPalette initialQuery and renders live and current conversation badges independently of actions", () => {
  const conversations: ChatSummary[] = [
    {
      id: "c1",
      title: "Active chat",
      leaf: null,
      updatedAt: Date.now() - 60_000,
      status: "running",
      origin: "webui",
    },
    {
      id: "c2",
      title: "Idle chat",
      leaf: null,
      updatedAt: Date.now() - 120_000,
      status: "completed",
      origin: "webui",
    },
  ];
  const html = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <CommandPalette
        initialTab="all"
        initialQuery="Active"
        client={{ workbenchRead: vi.fn() }}
        conversations={conversations}
        currentConversationId="c1"
        activeConversationIds={["c1"]}
        actions={[{ id: "a", label: "Action" }]}
        onSelectConversation={() => {}}
        onSelectMessageHit={() => {}}
        onClose={() => {}}
      />
    </LocaleProvider>,
  );
  expect(html).toContain('value="Active"');
  expect(html).toContain('class="status-dot live"');
  expect(html).toContain('class="cmd-palette-badge">Current<');
});

it("detects IME composition across native and React keyboard events including keyCode 229", () => {
  expect(isComposingEvent({ isComposing: true })).toBe(true);
  expect(isComposingEvent({ keyCode: 229 })).toBe(true);
  expect(isComposingEvent({ nativeEvent: { isComposing: true } })).toBe(true);
  expect(isComposingEvent({ nativeEvent: { keyCode: 229 } })).toBe(true);
  expect(isComposingEvent({ isComposing: false, keyCode: 13 })).toBe(false);
  expect(
    isComposingEvent({ nativeEvent: { isComposing: false, keyCode: 27 } }),
  ).toBe(false);
});

it("CommandPalette and ChatSearchBar ignore Enter and Escape during IME composition", async () => {
  const root = headlessRoot();
  const client = stubClient();
  const onRun = vi.fn();
  const onClose = vi.fn();
  const actions: PaletteAction[] = [{ id: "act", label: "Action", run: onRun }];
  const conversations: ChatSummary[] = [];
  let paletteTree: ReactNode;
  function PaletteProbe() {
    paletteTree = CommandPalette({
      initialTab: "all",
      client,
      conversations,
      actions,
      onSelectConversation: () => {},
      onSelectMessageHit: () => {},
      onClose,
    });
    return null;
  }
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <PaletteProbe />
        </LocaleProvider>,
      ),
    );
    const [dialog] = elementsWhere(
      paletteTree,
      (el) => el.props.role === "dialog",
    );
    const [paletteInput] = elementsWhere(
      paletteTree,
      (el) => el.type === "input",
    );
    const onDialogKey = dialog?.props.onKeyDown as
      | ((event: {
          key: string;
          nativeEvent: { isComposing?: boolean; keyCode?: number };
          preventDefault: () => void;
          stopPropagation: () => void;
        }) => void)
      | undefined;
    const composingEnter = {
      key: "Enter",
      nativeEvent: { isComposing: true },
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    const safariEsc = {
      key: "Escape",
      nativeEvent: { isComposing: false, keyCode: 229 },
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    await act(async () => {
      (paletteInput.props.onKeyDown as typeof onDialogKey)?.(composingEnter);
      onDialogKey?.(safariEsc);
    });
    expect(onRun).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(composingEnter.preventDefault).not.toHaveBeenCalled();
    expect(safariEsc.preventDefault).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }

  // ChatSearchBar also ignores composing Enter and Escape.
  const searchRoot = headlessRoot();
  const searchClient = stubClient();
  const onSearchClose = vi.fn();
  const onSelectHit = vi.fn();
  let searchTree: ReactNode;
  function SearchProbe() {
    searchTree = ChatSearchBar({
      conversationId: "c1",
      leaf: null,
      client: searchClient,
      onSelectHit,
      onClose: onSearchClose,
    });
    return null;
  }
  try {
    await act(async () =>
      searchRoot.render(
        <LocaleProvider initial="en">
          <SearchProbe />
        </LocaleProvider>,
      ),
    );
    const [input] = elementsWhere(
      searchTree,
      (el) => el.type === "input" && el.props.type === "search",
    );
    const onInputKey = input?.props.onKeyDown as
      | ((event: {
          key: string;
          nativeEvent: { isComposing?: boolean; keyCode?: number };
          preventDefault: () => void;
          stopPropagation: () => void;
        }) => void)
      | undefined;
    const composingEsc = {
      key: "Escape",
      nativeEvent: { isComposing: true },
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    const safariEnter = {
      key: "Enter",
      nativeEvent: { isComposing: false, keyCode: 229 },
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    await act(async () => {
      onInputKey?.(composingEsc);
      onInputKey?.(safariEnter);
    });
    expect(onSearchClose).not.toHaveBeenCalled();
    expect(composingEsc.preventDefault).not.toHaveBeenCalled();
    expect(safariEnter.preventDefault).not.toHaveBeenCalled();
  } finally {
    await act(async () => searchRoot.unmount());
  }
});

it("useAppPalette guards Find in this conversation and message jump when preview close is blocked", async () => {
  const root = headlessRoot();
  const onCloseDrawer = vi.fn();
  let allowClose = false;
  const selectChat = vi.fn(() => allowClose);
  const onBeforeOpenChatSearch = vi.fn(() => allowClose);
  let state!: ReturnType<typeof useAppPalette>;
  function Probe() {
    state = useAppPalette({
      canSearchChat: true,
      canExportChat: false,
      canChooseFolder: false,
      selectChat,
      openFolderPicker: () => {},
      onTogglePanel: () => {},
      onRefresh: () => {},
      onCloseDrawer,
      onBeforeOpenChatSearch,
    });
    return null;
  }
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      ),
    );
    const findAction = state.paletteActions.find(
      (action) => action.id === "find-in-chat",
    );
    expect(findAction).toBeDefined();

    // Blocked when dirty preview refuses to close.
    await act(async () => {
      findAction?.run?.();
    });
    expect(onBeforeOpenChatSearch).toHaveBeenCalledTimes(1);
    expect(state.chatSearchRequest).toBe(0);

    await act(async () => {
      state.onSelectMessageHit(
        {
          conversationId: "c2",
          title: "Two",
          updatedAt: 2,
          leaf: null,
          turnId: "t1",
          ordinal: 1,
          role: "assistant",
          snippet: "hello",
          matchStart: 0,
          matchEnd: 5,
        },
        "hello",
      );
    });
    expect(state.pendingSearchJump).toBeUndefined();
    expect(onCloseDrawer).toHaveBeenCalledTimes(1);

    // Proceeds once preview can close cleanly.
    allowClose = true;
    await act(async () => {
      findAction?.run?.();
    });
    expect(state.chatSearchRequest).toBe(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("isPostCompositionEnter matches only Safari post-composition Enter (keyCode 229 after compositionend)", () => {
  expect(
    isPostCompositionEnter({
      key: "Enter",
      isComposing: false,
      keyCode: 229,
    }),
  ).toBe(true);
  expect(
    isPostCompositionEnter({
      key: "Enter",
      nativeEvent: { isComposing: false, keyCode: 229 },
    }),
  ).toBe(true);
  // Active composition must never be prevented so IME commit is untouched.
  expect(
    isPostCompositionEnter({
      key: "Enter",
      isComposing: true,
      keyCode: 229,
    }),
  ).toBe(false);
  expect(
    isPostCompositionEnter({
      key: "Enter",
      isComposing: false,
      keyCode: 13,
    }),
  ).toBe(false);
  expect(
    isPostCompositionEnter({
      key: "Escape",
      isComposing: false,
      keyCode: 229,
    }),
  ).toBe(false);
});
