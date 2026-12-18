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

export function useAppPalette({
  chatId,
  canChooseFolder,
  selectChat,
  openFolderPicker,
  onTogglePanel,
  onRefresh,
  onCloseDrawer,
}: {
  chatId: string | null;
  canChooseFolder: boolean;
  selectChat(id?: string): void;
  openFolderPicker(): void;
  onTogglePanel(side: "left" | "right"): void;
  onRefresh(): void;
  onCloseDrawer(): void;
}) {
  const { t, locale, setLocale } = useT();
  const [palette, setPalette] = useState<{ open: boolean; tab: PaletteTab }>({
    open: false,
    tab: "all",
  });
  const [chatSearchRequest, setChatSearchRequest] = useState(0);
  const [chatExportRequest, setChatExportRequest] = useState(0);
  const [pendingSearchJump, setPendingSearchJump] =
    useState<PendingSearchJump>();
  const searchJumpTicketRef = useRef(0);

  const actionsRef = useRef({ onTogglePanel, onRefresh, onCloseDrawer });
  actionsRef.current = { onTogglePanel, onRefresh, onCloseDrawer };

  const togglePalette = useCallback(() => {
    setPalette((prev) =>
      prev.open ? { open: false, tab: "all" } : { open: true, tab: "all" },
    );
  }, []);
  const closePalette = useCallback(() => {
    setPalette({ open: false, tab: "all" });
  }, []);
  const openMessageSearch = useCallback(() => {
    setPalette({ open: true, tab: "messages" });
  }, []);
  const onSelectMessageHit = useCallback(
    (hit: ChatSearchHit, query: string) => {
      const ticket = ++searchJumpTicketRef.current;
      setPendingSearchJump({
        conversationId: hit.conversationId,
        hit,
        query,
        ticket,
      });
      selectChat(hit.conversationId);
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
    const items: PaletteAction[] = [
      {
        id: "new-chat",
        label: t("New conversation"),
        hint: "Alt+N",
        run: () => selectChat(),
      },
      {
        id: "search-messages",
        label: t("Search all messages"),
        run: () => setPalette({ open: true, tab: "messages" }),
      },
      {
        id: "toggle-left",
        label: t("Toggle conversation navigation"),
        hint: "Mod+B",
        run: () => actionsRef.current.onTogglePanel("left"),
      },
      {
        id: "toggle-right",
        label: t("Toggle workspace panels"),
        hint: "Mod+Shift+B",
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
    ];
    if (chatId) {
      items.unshift(
        {
          id: "find-in-chat",
          label: t("Find in this conversation"),
          run: () => setChatSearchRequest((n) => n + 1),
        },
        {
          id: "export-markdown",
          label: t("Export conversation as Markdown"),
          run: () => setChatExportRequest((n) => n + 1),
        },
      );
    }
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
    chatId,
    canChooseFolder,
  ]);

  return {
    palette,
    paletteActions,
    chatSearchRequest,
    chatExportRequest,
    pendingSearchJump,
    togglePalette,
    closePalette,
    openMessageSearch,
    onSelectMessageHit,
    onSearchJumpConsumed,
  };
}
