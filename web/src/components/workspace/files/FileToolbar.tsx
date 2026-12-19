/** Toolbar, breadcrumbs/search bar, and active upload progress rows for FilesPanel. */
import {
  FiChevronRight,
  FiEye,
  FiEyeOff,
  FiFilePlus,
  FiFolder,
  FiFolderPlus,
  FiHome,
  FiRefreshCw,
  FiSearch,
  FiUpload,
  FiX,
} from "react-icons/fi";
import { isComposingEvent } from "../../../app/use-app-shortcuts";
import type { BreadcrumbSegment } from "../../../client/user-files";
import { useT } from "../../../i18n/locale";

export interface UploadItem {
  id: string;
  name: string;
  dir: string;
  phase: "uploading" | "done" | "error";
  percent: number;
  error?: string;
}

export function FileToolbar({
  baseCwd,
  homeDir,
  absPath,
  currentPath,
  atProject,
  atHome,
  canMutateHere,
  showHidden,
  searching,
  searchQuery,
  crumbs,
  uploads,
  onNavigate,
  onStartCreate,
  onStartUpload,
  onToggleShowHidden,
  onToggleSearching,
  onSearchQueryChange,
  onCloseSearch,
  onRefresh,
  onDismissUpload,
}: {
  baseCwd: string;
  homeDir: string;
  absPath?: string;
  currentPath: string;
  atProject: boolean;
  atHome: boolean;
  canMutateHere: boolean;
  showHidden: boolean;
  searching: boolean;
  searchQuery: string;
  crumbs: readonly BreadcrumbSegment[];
  uploads: readonly UploadItem[];
  onNavigate(path: string): void;
  onStartCreate(
    dir: string,
    dirLabel: string | null,
    kind: "file" | "dir",
  ): void;
  onStartUpload(dir: string): void;
  onToggleShowHidden(): void;
  onToggleSearching(): void;
  onSearchQueryChange(value: string): void;
  onCloseSearch(): void;
  onRefresh(): void;
  onDismissUpload(id: string): void;
}) {
  const { t } = useT();

  return (
    <>
      <header className="panel-crumbs files-toolbar">
        <button
          type="button"
          className={`crumb${atProject && baseCwd ? " active" : ""}`}
          title={
            baseCwd ? `${t("Project folder:")} ${baseCwd}` : t("Project folder")
          }
          aria-label={t("Project folder")}
          disabled={!baseCwd}
          onClick={() => onNavigate("")}
        >
          <FiFolder aria-hidden="true" />
        </button>
        {homeDir ? (
          <button
            type="button"
            className={`crumb${atHome && !atProject ? " active" : ""}`}
            title={`${t("Home folder:")} ${homeDir}`}
            aria-label={t("Home folder")}
            disabled={!baseCwd}
            onClick={() => onNavigate(homeDir)}
          >
            <FiHome aria-hidden="true" />
          </button>
        ) : null}
        <span className="files-toolbar-spacer" />
        <button
          type="button"
          className="crumb"
          title={t("New file")}
          aria-label={t("New file")}
          disabled={!canMutateHere}
          onClick={() => onStartCreate(currentPath, null, "file")}
        >
          <FiFilePlus aria-hidden="true" />
        </button>
        <button
          type="button"
          className="crumb"
          title={t("New folder")}
          aria-label={t("New folder")}
          disabled={!canMutateHere}
          onClick={() => onStartCreate(currentPath, null, "dir")}
        >
          <FiFolderPlus aria-hidden="true" />
        </button>
        <button
          type="button"
          className="crumb"
          title={t("Upload files to this folder")}
          aria-label={t("Upload files to this folder")}
          disabled={!canMutateHere}
          onClick={() => onStartUpload(currentPath)}
        >
          <FiUpload aria-hidden="true" />
        </button>
        <button
          type="button"
          className={`crumb${showHidden ? " active" : ""}`}
          title={showHidden ? t("Hide hidden files") : t("Show hidden files")}
          aria-label={
            showHidden ? t("Hide hidden files") : t("Show hidden files")
          }
          aria-pressed={showHidden}
          onClick={onToggleShowHidden}
        >
          {showHidden ? (
            <FiEye aria-hidden="true" />
          ) : (
            <FiEyeOff aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          className={`crumb${searching ? " active" : ""}`}
          title={t("Search files…")}
          aria-label={t("Search files…")}
          aria-pressed={searching}
          disabled={!baseCwd}
          onClick={onToggleSearching}
        >
          <FiSearch aria-hidden="true" />
        </button>
        <button
          type="button"
          className="crumb"
          title={t("Refresh files")}
          aria-label={t("Refresh files")}
          disabled={!baseCwd}
          onClick={onRefresh}
        >
          <FiRefreshCw aria-hidden="true" />
        </button>
      </header>

      <div className="panel-crumbs files-pathrow">
        {searching ? (
          <label className="file-filter inline">
            <FiSearch aria-hidden="true" />
            <input
              // biome-ignore lint/a11y/noAutofocus: opened by explicit search toggle
              autoFocus
              value={searchQuery}
              aria-label={t("Search files…")}
              placeholder={t("Search files…")}
              onChange={(event) => onSearchQueryChange(event.target.value)}
              onKeyDown={(event) => {
                if (isComposingEvent(event)) return;
                if (event.key === "Escape") onCloseSearch();
              }}
            />
            <button
              type="button"
              className="crumb"
              aria-label={t("Close")}
              onClick={() => {
                if (searchQuery) onSearchQueryChange("");
                else onCloseSearch();
              }}
            >
              <FiX aria-hidden="true" />
            </button>
          </label>
        ) : (
          <nav
            className="files-breadcrumbs"
            aria-label={t("Current path")}
            title={absPath ?? baseCwd}
          >
            {crumbs.map((seg, index) => (
              <span className="crumb-seg" key={seg.path || "root"}>
                {index > 0 && <FiChevronRight aria-hidden="true" />}
                <button
                  type="button"
                  className={`crumb${seg.path === currentPath ? " active" : ""}`}
                  title={seg.path || baseCwd}
                  disabled={!baseCwd}
                  onClick={() => onNavigate(seg.path)}
                >
                  {seg.label}
                </button>
              </span>
            ))}
          </nav>
        )}
      </div>

      {uploads.length > 0 && (
        <div className="file-uploads">
          {uploads.map((item) => (
            <div className="file-upload-row" key={item.id}>
              <div className="file-upload-head">
                <span className="file-upload-name" title={item.name}>
                  {item.name}
                </span>
                <span className="file-upload-state">
                  {item.phase === "uploading"
                    ? `${item.percent}%`
                    : item.phase === "done"
                      ? t("Uploaded")
                      : item.error || t("Upload failed")}
                </span>
                {item.phase !== "uploading" && (
                  <button
                    type="button"
                    className="crumb"
                    aria-label={t("Close")}
                    onClick={() => onDismissUpload(item.id)}
                  >
                    <FiX aria-hidden="true" />
                  </button>
                )}
              </div>
              {item.phase === "uploading" && (
                <progress max={100} value={item.percent} />
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
