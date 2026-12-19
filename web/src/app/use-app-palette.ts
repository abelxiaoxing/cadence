/** Command palette state, shell-only action catalog, and cross-conversation
 * search jump handoff to the active chat workspace. */
import { useCallback, useMemo, useRef, useState } from "react";
import type { ChatSearchHit } from "../../../src/service/contracts/workbench.ts";
import type {
  PaletteAction,
  PaletteTab,
} from "../components/workspace/CommandPalette";
import type { PendingSearchJump } from "../components/workspace/chat/types";
import { useT } from "../i18n/locale";
import { chooseTheme, currentTheme, nextTheme } from "../layout/theme";
import { formatShortcutHint, isApplePlatform } from "./use-app-shortcuts";

export function useAppPalette({
  canSearchChat,
  canExportChat,
  canChooseFolder,
  selectChat,
  openFolderPicker,
  onTogglePanel,
  onRefresh,
  onCloseDrawer,
  onBeforeOpenChatSearch,
}: {
  canSearchChat: boolean;
  canExportChat: boolean;
  canChooseFolder: boolean;
  selectChat(id?: string): boolean | void;
  openFolderPicker(): void;
  onTogglePanel(side: "left" | "right"): void;
  onRefresh(): void;
  onCloseDrawer(): void;
  onBeforeOpenChatSearch?(): boolean;
}) {
  const { t, locale, setLocale } = useT();
  const [palette, setPalette] = useState<{ open: boolean; tab: PaletteTab }>({
    open: false,
    tab: "all",
  });
  const [paletteSeedQuery, setPaletteSeedQuery] = useState("");
  const [chatSearchRequest, setChatSearchRequest] = useState(0);
  const [chatExportRequest, setChatExportRequest] = useState(0);
  const [pendingSearchJump, setPendingSearchJump] =
    useState<PendingSearchJump>();
  const searchJumpTicketRef = useRef(0);

  const actionsRef = useRef({
    onTogglePanel,
    onRefresh,
    onCloseDrawer,
    onBeforeOpenChatSearch,
  });
  actionsRef.current = {
    onTogglePanel,
    onRefresh,
    onCloseDrawer,
    onBeforeOpenChatSearch,
  };

  const openPalette = useCallback(() => {
    actionsRef.current.onCloseDrawer();
    setPaletteSeedQuery("");
    setPalette({ open: true, tab: "all" });
  }, []);
  const togglePalette = useCallback(() => {
    setPaletteSeedQuery("");
    setPalette((prev) =>
      prev.open ? { open: false, tab: "all" } : { open: true, tab: "all" },
    );
  }, []);
  const closePalette = useCallback(() => {
    setPaletteSeedQuery("");
    setPalette({ open: false, tab: "all" });
  }, []);
  const setPaletteTab = useCallback((tab: PaletteTab) => {
    setPalette((prev) => (prev.open ? { ...prev, tab } : prev));
  }, []);
  const openMessageSearch = useCallback((seedQuery?: string) => {
    actionsRef.current.onCloseDrawer();
    setPaletteSeedQuery(typeof seedQuery === "string" ? seedQuery : "");
    setPalette({ open: true, tab: "messages" });
  }, []);
  const openChatSearch = useCallback(() => {
    if (actionsRef.current.onBeforeOpenChatSearch?.() === false) return;
    actionsRef.current.onCloseDrawer();
    setChatSearchRequest((n) => n + 1);
  }, []);
  const exportChatMarkdown = useCallback(() => {
    actionsRef.current.onCloseDrawer();
    setChatExportRequest((n) => n + 1);
  }, []);
  const onSelectMessageHit = useCallback(
    (hit: ChatSearchHit, query: string) => {
      if (selectChat(hit.conversationId) === false) {
        actionsRef.current.onCloseDrawer();
        return;
      }
      const ticket = ++searchJumpTicketRef.current;
      setPendingSearchJump({
        conversationId: hit.conversationId,
        hit,
        query,
        ticket,
      });
      actionsRef.current.onCloseDrawer();
    },
    [selectChat],
  );
  const onSearchJumpConsumed = useCallback((ticket: number) => {
    setPendingSearchJump((prev) =>
      prev?.ticket === ticket ? undefined : prev,
    );
  }, []);

  const paletteActions = useMemo<PaletteAction[]>(() => {
    const apple = isApplePlatform();
    const items: PaletteAction[] = [
      {
        id: "new-chat",
        label: t("New conversation"),
        hint: formatShortcutHint(apple ? "Mod+Shift+O" : "Alt+N", apple),
        run: () => selectChat(),
      },
      {
        id: "search-messages",
        label: t("Search all messages"),
        switchTab: "messages",
      },
      {
        id: "toggle-left",
        label: t("Toggle conversation navigation"),
        hint: formatShortcutHint("Mod+B", apple),
        run: () => actionsRef.current.onTogglePanel("left"),
      },
      {
        id: "toggle-right",
        label: t("Toggle workspace panels"),
        hint: formatShortcutHint("Mod+Shift+B", apple),
        run: () => actionsRef.current.onTogglePanel("right"),
      },
      {
        id: "theme",
        label: t("Switch theme"),
        run: () => chooseTheme(nextTheme(currentTheme())),
      },
      {
        id: "locale",
        label: locale === "zh" ? "Switch to English" : "切换到中文",
        run: () => setLocale(locale === "zh" ? "en" : "zh"),
      },
      {
        id: "refresh",
        label: t("Refresh status"),
        run: () => actionsRef.current.onRefresh(),
      },
      {
        id: "shortcuts",
        label: t("Keyboard shortcuts"),
        showShortcuts: true,
      },
    ];
    const chatItems: PaletteAction[] = [];
    if (canSearchChat) {
      chatItems.push({
        id: "find-in-chat",
        label: t("Find in this conversation"),
        run: openChatSearch,
      });
    }
    if (canExportChat) {
      chatItems.push({
        id: "export-markdown",
        label: t("Export conversation as Markdown"),
        run: exportChatMarkdown,
      });
    }
    if (chatItems.length) items.unshift(...chatItems);
    if (canChooseFolder) {
      items.push({
        id: "choose-folder",
        label: t("Choose folder"),
        run: openFolderPicker,
      });
    }
    return items;
  }, [
    t,
    locale,
    setLocale,
    selectChat,
    openFolderPicker,
    openChatSearch,
    exportChatMarkdown,
    canSearchChat,
    canExportChat,
    canChooseFolder,
  ]);

  return {
    palette,
    paletteSeedQuery,
    paletteActions,
    chatSearchRequest,
    chatExportRequest,
    pendingSearchJump,
    openPalette,
    togglePalette,
    closePalette,
    setPaletteTab,
    openMessageSearch,
    openChatSearch,
    exportChatMarkdown,
    onSelectMessageHit,
    onSearchJumpConsumed,
  };
}
