import { randomUUID } from "node:crypto";
import {
  act,
  type ComponentProps,
  isValidElement,
  type ReactElement,
  type ReactNode,
  Suspense,
  startTransition,
  useLayoutEffect,
} from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { ServiceClient } from "../../src/service-client.ts";
import type { ReceiptLookup } from "../../src/service-contract.ts";
import { App } from "../../web/src/App";
import * as appDialogsMod from "../../web/src/app/AppDialogs";
import { useBackgroundNotifications } from "../../web/src/app/AppNotifications";
import {
  preloadProjectPicker,
  preloadServiceDialog,
} from "../../web/src/app/app-capabilities";
import {
  LazyProjectPicker,
  LazyServiceDialog,
} from "../../web/src/app/lazy-views";
import { useAppCacheSync } from "../../web/src/app/use-app-cache-sync";
import { useAppShortcuts } from "../../web/src/app/use-app-shortcuts";
import { useGuardedNavigation } from "../../web/src/app/use-guarded-navigation";
import { ConversationViewCache } from "../../web/src/client/conversation-cache";
import { requestNotificationPermission } from "../../web/src/client/notification-permission";
import { ObservationAccess } from "../../web/src/client/observer";
import * as workspaceMod from "../../web/src/client/use-workspace";
import { ReceiptPanel } from "../../web/src/components/actions/ReceiptPanel";
import { LocaleProvider } from "../../web/src/i18n/locale";
import * as shellMod from "../../web/src/layout/AppShell";
import { lazyComponent } from "../../web/src/layout/lazy-component";
import {
  DEFAULT_LAYOUT,
  workspaceLayout,
} from "../../web/src/layout/workspace-layout";
import { deferred } from "../helpers/service-http-fixture.ts";
import { receipt, transport } from "./fixtures";

function headlessRoot() {
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal("document", { documentElement: { dataset: {} }, title: "" });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  return createRoot(container as unknown as HTMLElement);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("ignores failed overlay hints without hiding explicit failures or poisoning retries", async () => {
  for (const [view, hint] of [
    [LazyProjectPicker, preloadProjectPicker],
    [LazyServiceDialog, preloadServiceDialog],
  ] as const) {
    let loads = 0;
    const overlay = lazyComponent(async () => {
      if (++loads === 1) throw new Error("offline");
      return () => null;
    });
    vi.spyOn(view, "preload").mockImplementation(overlay.preload);
    const warming = hint();
    await expect(view.preload()).rejects.toThrow("offline");
    await warming;
    await view.preload();
    expect(loads).toBe(2);
  }
});

it("uses site notification permission, never re-prompts after dismissal and closes alerts on revocation", async () => {
  const root = headlessRoot();
  const page = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", page);
  const close = vi.fn();
  const show = vi.fn();
  class DesktopNotification {
    static permission: NotificationPermission = "denied";
    static requestPermission = vi.fn(
      async () => DesktopNotification.permission,
    );
    close = close;
    constructor(title: string, options: NotificationOptions) {
      show(title, options.body);
    }
  }
  vi.stubGlobal("Notification", DesktopNotification);
  const draw = (
    busy: boolean,
    attention?: "design",
    signInRequired = false,
  ) => {
    return act(async () => {
      root.render(
        <Probe
          busy={busy}
          attention={attention}
          signInRequired={signInRequired}
        />,
      );
    });
  };
  function Probe(props: {
    busy: boolean;
    attention?: "design";
    signInRequired: boolean;
  }) {
    useBackgroundNotifications({ ...props, projectLabel: "example" });
    return null;
  }
  try {
    requestNotificationPermission();
    expect(DesktopNotification.requestPermission).not.toHaveBeenCalled();
    DesktopNotification.permission = "default";
    requestNotificationPermission();
    requestNotificationPermission();
    expect(DesktopNotification.requestPermission).toHaveBeenCalledTimes(1);
    DesktopNotification.permission = "granted";
    await draw(true);
    await draw(false);
    expect(show).not.toHaveBeenCalled();
    page.hidden = true;
    await draw(true);
    await draw(false);
    await draw(false, "design");
    await draw(false, "design");
    expect(show.mock.calls).toEqual([
      ["Cadence · example", "Background task finished."],
      ["Cadence · example", "Design choices are waiting for your input."],
    ]);
    await draw(false, undefined, true);
    expect(close).toHaveBeenCalledTimes(2);
    DesktopNotification.permission = "denied";
    await draw(true);
    await draw(false);
    expect(show).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
  }
});

it("leaves browser search shortcuts untouched while retaining panel shortcuts", async () => {
  const root = headlessRoot();
  const doc = Object.assign(new EventTarget(), { querySelector: () => null });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("navigator", { platform: "Linux" });
  const toggle = vi.fn();
  function Probe() {
    useAppShortcuts({
      canFocusComposer: () => false,
      onTogglePanel: toggle,
      onNewChat: vi.fn(),
    });
    return null;
  }
  const press = (key: string, shiftKey = false) =>
    doc.dispatchEvent(
      Object.assign(new Event("keydown", { cancelable: true }), {
        key,
        ctrlKey: true,
        shiftKey,
      }),
    );
  try {
    await act(async () => root.render(<Probe />));
    expect(press("k")).toBe(true);
    expect(press("f", true)).toBe(true);
    expect(press("b")).toBe(false);
    expect(toggle).toHaveBeenCalledWith("left");
  } finally {
    await act(async () => root.unmount());
  }
});

it("a suspended sign-in render cannot purge the visible chat, but access denial clears it synchronously", async () => {
  const root = headlessRoot();
  const access = new ObservationAccess();
  const cache = new ConversationViewCache();
  cache.put("chat", null, {
    summary: null,
    leaf: null,
    pinned: false,
    branches: 0,
    runs: [],
    first: null,
    count: 0,
    turns: [],
    scrollTop: 120,
    stick: false,
    measuredHeights: new Map(),
  });
  const suspended = vi.fn();
  const pause = new Promise<never>(() => {});
  function Probe({ pending }: { pending: boolean }) {
    useAppCacheSync({
      projectCache: cache,
      access,
      signInRequired: pending,
      projectObserved: false,
      observedWorkspaceId: null,
      conversationAvailable: false,
      chatsLoading: false,
      chatId: "chat",
      leaf: null,
      isChatBusy: false,
      activeWorkflowIds: [],
      filesCwd: "",
      filesTab: false,
      previewPath: null,
      onCheckDiskChanged: vi.fn(),
      onOpenFilePreview: vi.fn(),
      onCloseDrawer: vi.fn(),
    });
    if (pending) {
      suspended();
      throw pause;
    }
    return null;
  }
  const draw = (pending: boolean) =>
    root.render(
      <Suspense fallback={null}>
        <Probe pending={pending} />
      </Suspense>,
    );
  try {
    await act(async () => draw(false));
    await act(async () => startTransition(() => draw(true)));
    expect(suspended).toHaveBeenCalled();
    expect(cache.get("chat", null)?.scrollTop).toBe(120);
    access.refuse("viewer", "forbidden");
    expect(cache.size).toBe(0);
  } finally {
    await act(async () => root.unmount());
  }
});

it("a pending folder render cannot bypass the visible preview guard or redirect a retained navigation handler", async () => {
  const root = headlessRoot();
  const select = vi.fn();
  const choose = vi.fn();
  const requestClose = vi.fn(() => false);
  const suspended = vi.fn();
  const pause = new Promise<never>(() => {});
  const leave = { current: null as (() => boolean) | null };
  let selectChat!: (id?: string) => boolean;
  let openFolder!: () => void;
  function Probe({ cwd, pending }: { cwd: string; pending: boolean }) {
    const go = useGuardedNavigation({
      transitions: {
        selectChat: select,
        selectTask: vi.fn(),
        selectScope: vi.fn(),
        backFromAgent: vi.fn(),
        setReference: vi.fn(),
      },
      closeDrawer: vi.fn(),
      openAgent: vi.fn(),
      setProjectOpen: vi.fn(),
      chatId: "chat",
      filesConversationId: "files",
      workingFolder: cwd,
      activityEmpty: false,
      previewPath: cwd === "/visible" ? "dirty.ts" : null,
      requestClose,
      leaveGuardRef: leave,
      onChooseFolder: choose,
    });
    useLayoutEffect(() => {
      selectChat = go.selectChat;
      openFolder = go.openFolderPicker;
    });
    if (pending) {
      suspended();
      throw pause;
    }
    return null;
  }
  const draw = (cwd: string, pending = false) =>
    root.render(
      <Suspense fallback={null}>
        <Probe cwd={cwd} pending={pending} />
      </Suspense>,
    );
  try {
    await act(async () => draw("/visible"));
    const retained = selectChat;
    const chooseFolder = openFolder;
    await act(async () => startTransition(() => draw("/pending", true)));
    expect(suspended).toHaveBeenCalled();
    expect(retained("next")).toBe(false);
    expect(leave.current?.()).toBe(false);
    expect(select).not.toHaveBeenCalled();
    chooseFolder();
    expect(choose).toHaveBeenLastCalledWith("/visible");
    await act(async () => draw("/committed"));
    expect(selectChat).toBe(retained);
    expect(openFolder).toBe(chooseFolder);
    chooseFolder();
    expect(choose).toHaveBeenLastCalledWith("/committed");
    expect(retained("next")).toBe(true);
    expect(select).toHaveBeenCalledWith(
      "next",
      expect.objectContaining({ workingFolder: "/committed" }),
    );
  } finally {
    await act(async () => root.unmount());
  }
  expect(leave.current).toBeNull();
});

function elementsWhere<P extends Record<string, unknown>>(
  node: ReactNode,
  match: (element: ReactElement<P>) => boolean,
): ReactElement<P>[] {
  if (Array.isArray(node))
    return node.flatMap((child) => elementsWhere(child, match));
  if (!isValidElement<P>(node)) return [];
  return [
    ...(match(node) ? [node] : []),
    ...elementsWhere(node.props.children as ReactNode, match),
  ];
}

it("recovers from a rejected receipt read and ignores replies from a replaced client", async () => {
  const root = headlessRoot();
  const previous = new ServiceClient(transport());
  const current = new ServiceClient(transport());
  const result = receipt();
  const oldRead = deferred<ReceiptLookup>();
  const newRead = deferred<ReceiptLookup>();
  const onChange = vi.fn();
  let panel!: ReactNode;
  function Probe({
    client,
    commandId,
  }: {
    client: ServiceClient;
    commandId: string;
  }) {
    panel = ReceiptPanel({ client, value: { commandId }, onChange });
    return null;
  }
  const button = () =>
    elementsWhere<{ disabled: boolean; onClick(): void }>(
      panel,
      (element) => element.type === "button",
    )[0].props;
  const draw = (client: ServiceClient, commandId: string) =>
    act(async () => {
      root.render(<Probe client={client} commandId={commandId} />);
    });
  try {
    await draw(previous, "not-a-uuid");
    await act(async () => {
      button().onClick();
    });
    expect(button().disabled).toBe(false);
    expect(renderToStaticMarkup(panel)).toContain('role="alert"');
    expect(onChange).not.toHaveBeenCalled();

    const old = vi
      .spyOn(previous, "receipt")
      .mockReturnValueOnce(oldRead.promise);
    vi.spyOn(current, "receipt").mockReturnValueOnce(newRead.promise);
    await draw(previous, result.commandId);
    await act(async () => {
      button().onClick();
    });
    expect(button().disabled).toBe(true);
    await draw(current, result.commandId);
    expect(old.mock.calls[0][1]?.aborted).toBe(true);
    expect(button().disabled).toBe(false);
    await act(async () => {
      button().onClick();
    });
    await act(async () => {
      oldRead.resolve({ status: "found", receipt: result });
    });
    expect(button().disabled).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    const lookup = { status: "found" as const, receipt: result };
    await act(async () => {
      newRead.resolve(lookup);
    });
    expect(button().disabled).toBe(false);
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      commandId: result.commandId,
      lookup,
    });
  } finally {
    await act(async () => root.unmount());
  }
});

it("closes every remaining background notification even if an earlier close throws", async () => {
  const root = headlessRoot();
  const page = Object.assign(new EventTarget(), { hidden: true });
  vi.stubGlobal("document", page);
  const closes: string[] = [];
  let seq = 0;
  class ThrowingNotification {
    static permission: NotificationPermission = "granted";
    readonly id = ++seq;
    close = vi.fn(() => {
      closes.push(`note-${this.id}`);
      if (this.id === 1) throw new Error("already closed");
    });
    constructor(_title: string, _options?: NotificationOptions) {}
  }
  vi.stubGlobal("Notification", ThrowingNotification);
  function Probe(props: {
    busy: boolean;
    attention?: "design";
    signInRequired: boolean;
  }) {
    useBackgroundNotifications({ ...props, projectLabel: "example" });
    return null;
  }
  const draw = (busy: boolean, attention?: "design", signInRequired = false) =>
    act(async () => {
      root.render(
        <Probe
          busy={busy}
          attention={attention}
          signInRequired={signInRequired}
        />,
      );
    });
  try {
    await draw(true);
    await draw(false);
    await draw(false, "design");
    await draw(false, undefined, true);
    expect(closes).toEqual(["note-1", "note-2"]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("useAppShortcuts defers handler updates until commit and skips omitted onNewChat", async () => {
  const root = headlessRoot();
  const doc = Object.assign(new EventTarget(), { querySelector: () => null });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("navigator", { platform: "Linux" });
  const committedToggle = vi.fn();
  const pendingToggle = vi.fn();
  const committedNewChat = vi.fn();
  const suspended = vi.fn();
  const pause = new Promise<never>(() => {});

  function Probe({
    pending,
    allowNewChat,
  }: {
    pending: boolean;
    allowNewChat: boolean;
  }) {
    useAppShortcuts({
      canFocusComposer: () => false,
      onTogglePanel: pending ? pendingToggle : committedToggle,
      onNewChat: allowNewChat ? committedNewChat : undefined,
    });
    if (pending) {
      suspended();
      throw pause;
    }
    return null;
  }

  const press = (init: Record<string, unknown>) =>
    doc.dispatchEvent(
      Object.assign(new Event("keydown", { cancelable: true }), init),
    );
  const draw = (pending: boolean, allowNewChat: boolean) =>
    root.render(
      <Suspense fallback={null}>
        <Probe pending={pending} allowNewChat={allowNewChat} />
      </Suspense>,
    );

  try {
    await act(async () => draw(false, true));
    await act(async () => startTransition(() => draw(true, false)));
    expect(suspended).toHaveBeenCalled();

    // Suspended render must not overwrite the committed handlers ref.
    expect(press({ key: "b", ctrlKey: true })).toBe(false);
    expect(committedToggle).toHaveBeenCalledWith("left");
    expect(pendingToggle).not.toHaveBeenCalled();
    expect(press({ key: "n", altKey: true })).toBe(false);
    expect(committedNewChat).toHaveBeenCalledTimes(1);

    // Committing without onNewChat makes Alt+N and Ctrl+Shift+O safe no-ops.
    await act(async () => draw(false, false));
    expect(press({ key: "n", altKey: true })).toBe(true);
    expect(press({ key: "o", ctrlKey: true, shiftKey: true })).toBe(true);
    expect(committedNewChat).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("AppShell consumes Escape only while more-menu is open and marks topbar-title inert under drawers or overlays", async () => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  const basePanels = {
    ...workspaceLayout(1280, DEFAULT_LAYOUT),
    overlay: null as "left" | "right" | null,
    navigation: true,
    inspector: false,
    className: "",
    closeDrawer: () => {},
    setDrawer: () => {},
    toggle: () => {},
    resize: () => {},
  };
  const chrome = {
    navigation: <nav>nav</nav>,
    inspector: <aside>inspector</aside>,
    status: <span>status</span>,
    folder: <span>folder</span>,
    content: <div>chat</div>,
  };

  // topbar-title inert covers both centre overlay and narrow-desktop drawer.
  expect(
    renderToStaticMarkup(
      <LocaleProvider initial="en">
        <shellMod.AppShell {...chrome} panels={basePanels} />
      </LocaleProvider>,
    ),
  ).toContain('<div class="topbar-title"></div>');
  expect(
    renderToStaticMarkup(
      <LocaleProvider initial="en">
        <shellMod.AppShell
          {...chrome}
          panels={{ ...basePanels, overlay: "right" }}
        />
      </LocaleProvider>,
    ),
  ).toContain('<div class="topbar-title" inert=""></div>');
  expect(
    renderToStaticMarkup(
      <LocaleProvider initial="en">
        <shellMod.AppShell
          {...chrome}
          panels={basePanels}
          overlay={<section>preview</section>}
        />
      </LocaleProvider>,
    ),
  ).toContain('<div class="topbar-title" inert=""></div>');

  const root = headlessRoot();
  let tree!: ReactNode;
  function Probe() {
    tree = shellMod.AppShell({ ...chrome, panels: basePanels });
    return null;
  }
  try {
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      );
    });
    const [moreDetails] = elementsWhere(
      tree,
      (el) => el.type === "details" && el.props.className === "more-menu",
    );
    expect(moreDetails).toBeDefined();
    const refObj = moreDetails.props.ref as {
      current: {
        open: boolean;
        querySelector: (selector: string) => { focus: () => void } | null;
      } | null;
    };
    const focus = vi.fn();
    const menuEl = {
      open: true,
      querySelector: (selector: string) =>
        selector === "summary" ? { focus } : null,
    };
    refObj.current = menuEl;
    const onKeyDown = moreDetails.props.onKeyDown as (event: {
      key: string;
      preventDefault: () => void;
      stopPropagation: () => void;
    }) => void;

    // While open, Escape prevents default & propagation, closes menu, focuses summary.
    const openEsc = {
      key: "Escape",
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    onKeyDown(openEsc);
    expect(openEsc.preventDefault).toHaveBeenCalledTimes(1);
    expect(openEsc.stopPropagation).toHaveBeenCalledTimes(1);
    expect(menuEl.open).toBe(false);
    expect(focus).toHaveBeenCalledTimes(1);

    // Once closed, Escape is left alone so document listeners (e.g. WorkflowAgentView) still receive it.
    focus.mockClear();
    const closedEsc = {
      key: "Escape",
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    onKeyDown(closedEsc);
    expect(closedEsc.preventDefault).not.toHaveBeenCalled();
    expect(closedEsc.stopPropagation).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("App keeps modalOpen in parity with ModelSettingsDialog, gates shortcuts on sign-in/agent, and avoids false notifications on passive refresh", async () => {
  const epoch = randomUUID();
  const loc = new URL("http://127.0.0.1/app#chat=chat-1");
  const focusComposer = vi.fn();
  const fakeComposer = { focus: focusComposer };
  const doc = Object.assign(new EventTarget(), {
    documentElement: { dataset: {} },
    title: "",
    hidden: true,
    activeElement: null,
    querySelector: (selector: string) =>
      selector === ".chat-composer textarea:not(:disabled)"
        ? fakeComposer
        : null,
  });
  const win = Object.assign(new EventTarget(), {
    location: loc,
    innerWidth: 1280,
    HTMLIFrameElement: class {},
    getSelection: () => null,
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal("location", loc);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLElement", class FakeElement {});
  vi.stubGlobal("navigator", { platform: "Linux" });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const notifications = vi.fn();
  class MockNotification {
    static permission: NotificationPermission = "granted";
    close = vi.fn();
    constructor(title: string, options?: NotificationOptions) {
      notifications(title, options?.body);
    }
  }
  vi.stubGlobal("Notification", MockNotification);

  let actionsFlag = true;
  const origUseWorkspace = workspaceMod.useWorkspace;
  vi.spyOn(workspaceMod, "useWorkspace").mockImplementation(
    (client, scope, _enabled, targetEpoch, access) => ({
      ...origUseWorkspace(client, scope, false, targetEpoch, access),
      attached: true,
      readCurrent: true,
      epoch,
      actions: actionsFlag,
      transportStatus: "current",
      workspace: {
        epoch,
        workspaceId: "ws-1",
        rootLabel: "/work/example",
        context: {
          epoch,
          accessGeneration: 1,
          configRev: 1,
          controlRev: 1,
          workspaceId: "ws-1",
          cwdId: "cwd-1",
          model: {
            sourceSelectionId: "sel-1",
            provider: "p",
            model: "m",
            api: "openai-completions",
            thinking: "off",
          },
          checkEnvGeneration: 1,
          checkoutGeneration: 0,
          observation: { identity: "a".repeat(64), complete: true },
        },
        activeTaskId: null,
        tasks: [],
        runs: [],
      } as unknown as ReturnType<typeof workspaceMod.useWorkspace>["workspace"],
    }),
  );

  let shellProps!: ComponentProps<typeof shellMod.AppShell>;
  vi.spyOn(shellMod, "AppShell").mockImplementation((props) => {
    shellProps = props;
    return <></>;
  });
  const dialogsState: {
    mounted: boolean;
    props: ComponentProps<typeof appDialogsMod.AppDialogs> | null;
  } = { mounted: false, props: null };
  vi.spyOn(appDialogsMod, "AppDialogs").mockImplementation((props) => {
    dialogsState.mounted = true;
    dialogsState.props = props;
    return <></>;
  });

  const api = {
    client: new ServiceClient({
      ...transport(),
      workbenchRead: async () => ({
        kind: "error",
        error: {
          code: "unavailable",
          effect: "none",
          recovery: "observe",
        },
      }),
    }),
    observe() {
      return { close() {} };
    },
  } as unknown as ComponentProps<typeof App>["api"];

  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: doc,
  });
  const root = createRoot(container as unknown as HTMLElement);
  const draw = (entryObservation?: {
    pending: boolean;
    error?: string;
    refresh(): void;
  }) => {
    dialogsState.mounted = false;
    dialogsState.props = null;
    return act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <App api={api} entryObservation={entryObservation} />
        </LocaleProvider>,
      );
    });
  };
  const press = async (init: Record<string, unknown>) => {
    let allowed = true;
    await act(async () => {
      allowed = doc.dispatchEvent(
        Object.assign(new Event("keydown", { cancelable: true }), init),
      );
    });
    return allowed;
  };

  try {
    // 1. Passive entry refresh completing (pending: true -> false) transitions mobileStatusDot
    // "busy" -> "ok" without firing a false desktop notification.
    await draw({ pending: true, refresh() {} });
    expect(shellProps.mobileStatusDot).toBe("busy");
    await draw({ pending: false, refresh() {} });
    expect(shellProps.mobileStatusDot).toBe("ok");
    expect(notifications).not.toHaveBeenCalled();

    // 2. Direct owner with actionsReady=true: opening Model Settings sets modalOpen=true and mounts AppDialogs.
    const openSettings = (
      shellProps.roleSettings as ReactElement<{ onOpenSettings(): void }>
    ).props.onOpenSettings;
    await act(async () => openSettings());
    expect(shellProps.modalOpen).toBe(true);
    expect(dialogsState.mounted).toBe(true);
    expect(dialogsState.props?.canOpenModelSettings).toBe(true);

    // If actionsReady flips false on a direct owner while Model Settings is open,
    // AppShell must release inert (modalOpen=false) in parity with AppDialogs unmounting.
    actionsFlag = false;
    await draw({ pending: false, refresh() {} });
    expect(shellProps.modalOpen).toBe(false);
    expect(dialogsState.mounted).toBe(false);

    // 3. While signed in and not viewing a subagent, '/' focuses composer and Alt+N is active.
    expect(await press({ key: "/" })).toBe(false);
    expect(focusComposer).toHaveBeenCalledTimes(1);
    expect(await press({ key: "n", altKey: true })).toBe(false);

    // Opening a subagent view updates mobileTitle via rosters.mobileTitle and disables '/' composer focus.
    const [conversationEl] = elementsWhere(
      shellProps.content,
      (el) => typeof el.props.onOpenAgent === "function",
    );
    await act(async () => {
      (
        conversationEl.props.onOpenAgent as (agent: {
          runId: string;
          stepId: string;
          label: string;
        }) => void
      )({ runId: "r1", stepId: "s1", label: "Researcher" });
    });
    expect(shellProps.mobileTitle).toBe("Researcher");
    expect(await press({ key: "/" })).toBe(true);
    expect(focusComposer).toHaveBeenCalledTimes(1);

    // 4. When signInRequired is true, '/' and new-chat shortcuts are gated off.
    await draw({ pending: false, error: "unauthenticated", refresh() {} });
    expect(shellProps.onNewChat).toBeUndefined();
    expect(await press({ key: "n", altKey: true })).toBe(true);
    expect(await press({ key: "o", ctrlKey: true, shiftKey: true })).toBe(true);
    expect(await press({ key: "/" })).toBe(true);
    expect(focusComposer).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});
