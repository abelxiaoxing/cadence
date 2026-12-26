import { act, Suspense, startTransition, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatSearchHit } from "../../src/service/contracts/workbench.ts";
import { useAppCacheSync } from "../../web/src/app/use-app-cache-sync";
import { useAppPalette } from "../../web/src/app/use-app-palette";
import { ConversationViewCache } from "../../web/src/client/conversation-cache";
import { ObservationAccess } from "../../web/src/client/observer";
import type { PendingSearchJump } from "../../web/src/components/workspace/chat/types";
import { LocaleProvider } from "../../web/src/i18n/locale";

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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("a suspended sign-in render cannot purge the visible chat or redirect its commands, but access denial clears it synchronously", async () => {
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
  const visible = vi.fn();
  const discarded = vi.fn();
  const suspended = vi.fn();
  const pause = new Promise<never>(() => {});
  let refresh!: () => void;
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
    const palette = useAppPalette({
      canSearchChat: false,
      canExportChat: false,
      canChooseFolder: false,
      selectChat: vi.fn(),
      openFolderPicker: vi.fn(),
      onTogglePanel: vi.fn(),
      onRefresh: pending ? discarded : visible,
      onCloseDrawer: vi.fn(),
    });
    useLayoutEffect(() => {
      refresh = palette.paletteActions.find((a) => a.id === "refresh")!.run!;
    });
    if (pending) {
      suspended();
      throw pause;
    }
    return null;
  }
  const draw = (pending: boolean) =>
    root.render(
      <LocaleProvider initial="en">
        <Suspense fallback={null}>
          <Probe pending={pending} />
        </Suspense>
      </LocaleProvider>,
    );
  try {
    await act(async () => draw(false));
    await act(async () => startTransition(() => draw(true)));
    expect(suspended).toHaveBeenCalled();
    refresh();
    expect(visible).toHaveBeenCalledTimes(1);
    expect(discarded).not.toHaveBeenCalled();
    expect(cache.get("chat", null)?.scrollTop).toBe(120);
    access.refuse("viewer", "forbidden");
    expect(cache.size).toBe(0);
  } finally {
    await act(async () => root.unmount());
  }
});

it("an unmounted search target cannot replay a jump after navigation, replacement or expiry", async () => {
  vi.useFakeTimers();
  const root = headlessRoot();
  const navigation = { current: 0 };
  let state!: {
    pendingSearchJump?: PendingSearchJump;
    onSelectMessageHit(hit: ChatSearchHit, query: string): void;
    onSearchJumpConsumed(ticket: number): void;
  };
  function Probe({ chatId }: { chatId: string }) {
    const palette = useAppPalette({
      chatId,
      navigation,
      canSearchChat: false,
      canExportChat: false,
      canChooseFolder: false,
      selectChat: () => {
        navigation.current++;
      },
      openFolderPicker: vi.fn(),
      onTogglePanel: vi.fn(),
      onRefresh: vi.fn(),
      onCloseDrawer: vi.fn(),
    });
    useLayoutEffect(() => {
      state = palette;
    });
    return null;
  }
  const draw = (chatId: string) =>
    root.render(
      <LocaleProvider initial="en">
        <Probe chatId={chatId} />
      </LocaleProvider>,
    );
  const select = (query: string) =>
    state.onSelectMessageHit(
      {
        conversationId: "a",
        title: "A",
        updatedAt: 2,
        leaf: null,
        turnId: "t1",
        ordinal: 1,
        role: "assistant",
        snippet: query,
        matchStart: 0,
        matchEnd: query.length,
      },
      query,
    );
  try {
    await act(async () => draw("a"));
    await act(async () => select("first"));
    const first = state.pendingSearchJump!.ticket;
    await act(async () => draw("b"));
    await act(async () => draw("a"));
    expect(state.pendingSearchJump).toBeUndefined();
    await act(async () => select("second"));
    navigation.current++;
    await act(async () => draw("a"));
    expect(state.pendingSearchJump).toBeUndefined();
    await act(async () => select("third"));
    await act(async () => state.onSearchJumpConsumed(first));
    expect(state.pendingSearchJump?.query).toBe("third");
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(state.pendingSearchJump).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
  }
});
