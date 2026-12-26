/* Extracted from the pi-web-ui-adapted App. MIT (c) 2026 xing-shuyin.
 * Shared conversation chrome for folder setup and selected conversations.
 * Presentation only: no client, owner, execution context or navigation route. */
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  FiChevronDown,
  FiChevronRight,
  FiDownload,
  FiFolder,
  FiGlobe,
  FiMenu,
  FiMoon,
  FiMoreHorizontal,
  FiServer,
  FiSidebar,
  FiSun,
  FiX,
} from "react-icons/fi";
import { formatShortcutHint, isApplePlatform } from "../components/ui/keyboard";
import { NewConversationIcon } from "../components/workspace/ConversationActions";
import { type MessageKey, useT } from "../i18n/locale";
import { Crystal } from "../optics/Crystal";
import { ConversationTitleHost } from "./ConversationTitle";
import { ResizeHandle } from "./ResizeHandle";
import { ToastStack } from "./ToastStack";
import {
  chooseTheme,
  currentTheme,
  nextTheme,
  subscribeTheme,
  type ThemeChoice,
} from "./theme";
import { attachFocusTrap, useDrawerFocus } from "./use-drawer-focus";
import { useMobileViewport } from "./use-mobile-viewport";
import type { usePanelLayout } from "./use-panel-layout";
import { useSwipeDrawer } from "./use-swipe-drawer";

const THEMES: Readonly<
  Record<ThemeChoice, readonly [typeof FiSun, MessageKey]>
> = {
  light: [FiSun, "Soft Mint"],
  dark: [FiMoon, "Obsidian"],
};

type PanelLayout = ReturnType<typeof usePanelLayout>;

export function AppShell({
  panels,
  navigation,
  inspector,
  inspectorLabel,
  inspectorTabs,
  toolbar,
  actions,
  notices,
  status,
  folder,
  mobileTitle,
  mobileBack,
  mobileStatusDot,
  onOpenService,
  onPreloadService,
  onNewChat,
  onExportMarkdown,
  roleSettings,
  content,
  overlay,
  modalOpen = false,
}: {
  panels: Omit<PanelLayout, "preview"> & { preview?: PanelLayout["preview"] };
  navigation: ReactNode;
  inspector: ReactNode;
  inspectorLabel?: string;
  /** The inspector's tab buttons; one Files tab when absent. */
  inspectorTabs?: ReactNode;
  toolbar?: ReactNode;
  actions?: ReactNode;
  notices?: ReactNode;
  status: ReactNode;
  folder: ReactNode;
  /** Compact single-row title shown in the mobile topbar; opens the detail sheet. */
  mobileTitle?: string;
  mobileBack?(): void;
  /** Glanceable status indicator beside the mobile topbar title. */
  mobileStatusDot?: "ok" | "busy" | "error" | "";
  onOpenService?(): void;
  onPreloadService?(): void;
  onNewChat?(): void;
  onExportMarkdown?(): void;
  roleSettings?: ReactNode;
  content: ReactNode;
  /** A layer covering the whole centre column. The content under it stays
   * mounted, but is inert and hidden from assistive technology until the
   * overlay goes away. */
  overlay?: ReactNode;
  /** True while a sibling modal covers the shell. */
  modalOpen?: boolean;
}) {
  const { t, locale, setLocale } = useT();
  const theme = useSyncExternalStore(
    subscribeTheme,
    currentTheme,
    currentTheme,
  );
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [ThemeIcon, themeName] = THEMES[theme];
  const themeTip = t("Theme: {current}. Switch to {next}.", {
    current: t(themeName),
    next: t(THEMES[nextTheme(theme)][1]),
  });
  const [titleHost, setTitleHost] = useState<HTMLDivElement | null>(null);
  // Keep drag frames local to the shell, not the app that owns preferences.
  const [left, previewLeft] = useState<number>();
  const [right, previewRight] = useState<number>();
  const display =
    panels.preview && (left !== undefined || right !== undefined)
      ? panels.preview(left, right)
      : panels;
  const { mobile, overlay: drawer } = display;
  const { closeDrawer } = panels;
  const layout = useRef<HTMLDivElement>(null);
  const moreMenu = useRef<HTMLDetailsElement>(null);
  const mobileFolderBox = useRef<HTMLDivElement>(null);
  const mobileTitleButton = useRef<HTMLButtonElement>(null);
  const mobileDetailsSheet = useRef<HTMLElement>(null);
  const hasFolder = Boolean(folder);
  const closeMore = () => {
    if (moreMenu.current) moreMenu.current.open = false;
  };
  useMobileViewport(mobile);
  useEffect(() => {
    if (!mobile) setDetailsOpen(false);
  }, [mobile]);
  useEffect(() => {
    if (!detailsOpen) return;
    return attachFocusTrap(
      mobileDetailsSheet.current,
      () => setDetailsOpen(false),
      mobileTitleButton.current,
    );
  }, [detailsOpen]);
  useEffect(() => {
    const box = mobileFolderBox.current;
    if (!mobile || !detailsOpen || !hasFolder || !box) return;
    const closeOnFolderAction = (event: Event) => {
      if ((event.target as Element | null)?.closest("button"))
        setDetailsOpen(false);
    };
    box.addEventListener("click", closeOnFolderAction);
    return () => box.removeEventListener("click", closeOnFolderAction);
  }, [mobile, detailsOpen, hasFolder]);
  useSwipeDrawer({
    enabled: mobile && !detailsOpen,
    open: drawer,
    onOpenChange: panels.setDrawer,
    container: layout,
  });
  useDrawerFocus(layout, drawer, !!drawer, closeDrawer);
  const toggleTheme = () => {
    chooseTheme(nextTheme(theme));
  };
  const toggleLocale = () => setLocale(locale === "zh" ? "en" : "zh");
  const titleText = mobileTitle || "Cadence";
  const resizing = left !== undefined || right !== undefined;
  return (
    <div
      className={`app${display.className}${mobile ? " is-mobile" : ""}${resizing ? " panel-resizing" : ""}`}
      inert={modalOpen || undefined}
    >
      <header
        className={`topbar${mobile ? " mobile-topbar" : ""}`}
        inert={mobile && detailsOpen}
      >
        <button
          type="button"
          className="panel-toggle navigation-toggle"
          aria-label={t("Toggle conversation navigation")}
          aria-expanded={mobile ? drawer === "left" : panels.navigation}
          aria-keyshortcuts={isApplePlatform() ? "Meta+B" : "Control+B"}
          title={`${t("Toggle conversation navigation")} · ${formatShortcutHint("Mod+B")}`}
          onClick={() => {
            setDetailsOpen(false);
            panels.toggle("left");
          }}
        >
          <FiMenu aria-hidden="true" />
        </button>
        {mobile ? (
          <>
            {mobileBack && (
              <button
                type="button"
                className="mobile-workflow-back"
                onClick={mobileBack}
              >
                {t("Back")}
              </button>
            )}
            <button
              ref={mobileTitleButton}
              type="button"
              className="mobile-title-trigger"
              aria-label={t("Session details")}
              aria-haspopup="dialog"
              aria-expanded={detailsOpen}
              onClick={() => {
                closeDrawer();
                setDetailsOpen((open) => !open);
              }}
            >
              {mobileStatusDot ? (
                <span
                  className={`status-dot ${mobileStatusDot}`}
                  aria-hidden="true"
                />
              ) : null}
              <span className="mobile-title-text">{titleText}</span>
              <FiChevronDown
                className="mobile-title-chevron"
                aria-hidden="true"
              />
            </button>
            {(actions || onNewChat) && (
              <div className="tb-actions mobile-tb-actions">
                {actions}
                {onNewChat && (
                  <button
                    type="button"
                    className="panel-toggle"
                    aria-label={t("New conversation")}
                    title={t("New conversation")}
                    onClick={onNewChat}
                  >
                    <NewConversationIcon />
                  </button>
                )}
              </div>
            )}
          </>
        ) : (
          <div className="topbar-flow">
            <span className="brand">
              <span className="brand-logo" aria-hidden="true">
                <Crystal />
              </span>
              <h1 className="brand-name">Cadence</h1>
            </span>
            {toolbar ? (
              <>
                <span className="tb-spacer" aria-hidden="true" />
                {toolbar}
                <span className="tb-spacer" aria-hidden="true" />
              </>
            ) : (
              <div
                className="topbar-title"
                ref={setTitleHost}
                inert={overlay != null || drawer !== null}
              />
            )}
            <div className="statusbar">{status}</div>
            <div className="tb-actions">
              {actions}
              <details
                className="more-menu"
                ref={moreMenu}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && moreMenu.current?.open) {
                    event.preventDefault();
                    event.stopPropagation();
                    moreMenu.current.open = false;
                    moreMenu.current.querySelector("summary")?.focus();
                  }
                }}
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget))
                    event.currentTarget.open = false;
                }}
              >
                <summary
                  className="chip"
                  aria-label={t("More")}
                  title={t("More")}
                >
                  <FiMoreHorizontal aria-hidden="true" />
                </summary>
                <div className="more-menu-items">
                  <button
                    type="button"
                    lang={locale === "zh" ? "en" : "zh-CN"}
                    onClick={toggleLocale}
                  >
                    <FiGlobe aria-hidden="true" />
                    {locale === "zh" ? "Switch to English" : "切换到中文"}
                  </button>
                  <button
                    type="button"
                    title={themeTip}
                    aria-label={themeTip}
                    onClick={toggleTheme}
                  >
                    <ThemeIcon aria-hidden="true" />
                    {t(themeName)}
                  </button>
                  {onExportMarkdown && (
                    <button
                      type="button"
                      onClick={() => {
                        closeMore();
                        onExportMarkdown();
                      }}
                    >
                      <FiDownload aria-hidden="true" />
                      <span>{t("Export conversation as Markdown")}</span>
                    </button>
                  )}
                  {roleSettings}
                  {onOpenService && (
                    <button
                      type="button"
                      aria-label={t("Cadence service")}
                      onMouseEnter={onPreloadService}
                      onFocus={onPreloadService}
                      onClick={() => {
                        closeMore();
                        onOpenService();
                      }}
                    >
                      <FiServer aria-hidden="true" />
                      <span>{t("Cadence service")}</span>
                    </button>
                  )}
                </div>
              </details>
            </div>
          </div>
        )}
        <button
          type="button"
          className="panel-toggle has-label inspector-toggle"
          aria-label={t("Toggle workspace panels")}
          aria-expanded={mobile ? drawer === "right" : panels.inspector}
          aria-keyshortcuts={
            isApplePlatform() ? "Meta+Shift+B" : "Control+Shift+B"
          }
          title={`${t("Toggle workspace panels")} · ${formatShortcutHint("Mod+Shift+B")}`}
          onClick={() => {
            setDetailsOpen(false);
            panels.toggle("right");
          }}
        >
          <FiSidebar aria-hidden="true" />
          <span>{inspectorLabel ?? t("Files")}</span>
        </button>
        {mobile && toolbar}
      </header>
      {notices}
      <div
        ref={layout}
        className="layout"
        style={
          {
            "--left-w": `${display.left}px`,
            "--right-w": `${display.right}px`,
          } as CSSProperties
        }
      >
        <button
          type="button"
          aria-label={t("Close drawer")}
          tabIndex={-1}
          className={`drawer-backdrop persistent${drawer ? " on" : ""}`}
          onClick={closeDrawer}
        />
        <section
          className={`panel-drawer drawer-left${drawer === "left" ? " open" : ""}`}
          aria-label={t("Conversation navigation")}
          tabIndex={-1}
          inert={
            mobile
              ? drawer !== "left"
              : !panels.navigation || drawer === "right"
          }
        >
          {navigation}
        </section>
        <ResizeHandle
          side="left"
          width={display.left}
          maximum={display.leftMaximum}
          disabled={mobile}
          onPreview={panels.preview ? previewLeft : undefined}
          onResize={(width) => {
            previewLeft(undefined);
            panels.resize("left", width);
          }}
        />
        {/* `.main-content` is `display: contents`: the content keeps its place
            among the column's flex children whether or not an overlay covers it. */}
        <ConversationTitleHost.Provider
          value={mobile || toolbar ? null : titleHost}
        >
          <main className="main" inert={drawer !== null || detailsOpen}>
            <div
              className="main-content"
              inert={overlay != null}
              aria-hidden={overlay != null ? true : undefined}
            >
              {content}
            </div>
            {overlay}
          </main>
        </ConversationTitleHost.Provider>
        <ResizeHandle
          side="right"
          width={display.right}
          maximum={display.rightMaximum}
          disabled={mobile}
          onPreview={panels.preview ? previewRight : undefined}
          onResize={(width) => {
            previewRight(undefined);
            panels.resize("right", width);
          }}
        />
        <section
          className={`panel-drawer drawer-right${drawer === "right" ? " open" : ""}`}
          aria-label={t("Files and history drawer")}
          tabIndex={-1}
          inert={mobile ? drawer !== "right" : !panels.inspector}
        >
          <div className="workbench-right">
            <nav className="rp-tabs" aria-label={t("Workspace panels")}>
              {inspectorTabs ?? (
                <span className="rp-tab" aria-current="true">
                  <FiFolder aria-hidden="true" />
                  {t("Files")}
                </span>
              )}
              <button
                type="button"
                className="panel-collapse-btn"
                aria-label={t("Collapse panel")}
                title={t("Collapse panel")}
                onClick={() => panels.toggle("right")}
              >
                <FiChevronRight aria-hidden="true" />
              </button>
            </nav>
            <div className="workbench-right-body">{inspector}</div>
          </div>
        </section>
      </div>
      {mobile && (
        <>
          <button
            type="button"
            tabIndex={-1}
            aria-label={t("Close details")}
            className={`mobile-details-backdrop${detailsOpen ? " on" : ""}`}
            hidden={!detailsOpen}
            onClick={() => setDetailsOpen(false)}
          />
          <section
            ref={mobileDetailsSheet}
            tabIndex={-1}
            className={`mobile-details-sheet${detailsOpen ? " open" : ""}`}
            role="dialog"
            aria-modal="true"
            aria-label={t("Session details")}
            hidden={!detailsOpen}
          >
            <header className="mobile-details-head">
              <div className="mobile-details-title">
                <span className="brand-logo" aria-hidden="true">
                  <Crystal />
                </span>
                <h2>{titleText}</h2>
              </div>
              <button
                type="button"
                className="ghost icon"
                aria-label={t("Close details")}
                onClick={() => {
                  setDetailsOpen(false);
                  mobileTitleButton.current?.focus({ preventScroll: true });
                }}
              >
                <FiX aria-hidden="true" />
              </button>
            </header>
            <div className="mobile-details-body">
              {folder && (
                <div className="mobile-details-section">
                  <h3>{t("Working folder")}</h3>
                  <div className="mobile-details-folder" ref={mobileFolderBox}>
                    {folder}
                  </div>
                </div>
              )}
              {onExportMarkdown && (
                <div className="mobile-details-section">
                  <h3>{t("Actions")}</h3>
                  <div className="mobile-details-actions">
                    <button
                      type="button"
                      onClick={() => {
                        setDetailsOpen(false);
                        closeDrawer();
                        onExportMarkdown();
                      }}
                    >
                      <FiDownload aria-hidden="true" />
                      <span>{t("Export conversation as Markdown")}</span>
                    </button>
                  </div>
                </div>
              )}
              <div className="mobile-details-section">
                <h3>{t("Status")}</h3>
                <div className="mobile-details-status">{status}</div>
              </div>
              <div className="mobile-details-section">
                <h3>{t("Preferences")}</h3>
                {roleSettings}
                <div className="mobile-details-actions">
                  <button
                    type="button"
                    lang={locale === "zh" ? "en" : "zh-CN"}
                    aria-label={
                      locale === "zh" ? "Switch to English" : "切换到中文"
                    }
                    onClick={toggleLocale}
                  >
                    <FiGlobe aria-hidden="true" />
                    <span>
                      {locale === "zh"
                        ? "Switch to English (EN)"
                        : "切换到中文"}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={themeTip}
                    onClick={toggleTheme}
                  >
                    <ThemeIcon aria-hidden="true" />
                    <span>{t(themeName)}</span>
                  </button>
                  {onOpenService && (
                    <button
                      type="button"
                      aria-label={t("Cadence service")}
                      onClick={() => {
                        setDetailsOpen(false);
                        onOpenService();
                      }}
                    >
                      <FiServer aria-hidden="true" />
                      <span>{t("Cadence service")}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </section>
        </>
      )}
      <ToastStack />
    </div>
  );
}
