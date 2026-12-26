import { Suspense, useState } from "react";
import {
  FiChevronDown,
  FiChevronRight,
  FiGitBranch,
  FiRefreshCw,
} from "react-icons/fi";
import { LazyDiffView } from "../../app/lazy-views";
import { useWorkbench } from "../../client/use-workbench";
import type { WorkspaceGit } from "../../client/use-workspace-git";
import { type Translator, useT } from "../../i18n/locale";
import { SectionBoundary } from "../../layout/SectionBoundary";
import { ActionDialog } from "../actions/ActionDialog";

function describeChange(status: string, t: Translator["t"]) {
  if (status === "??") return { label: t("Untracked") };
  if (status.includes("U") || status === "AA" || status === "DD")
    return { label: t("Conflict") };
  const stage =
    status[0] === "."
      ? t("Unstaged")
      : status[1] === "."
        ? t("Staged")
        : t("Staged and unstaged");
  const label = status.includes("R")
    ? t("Renamed")
    : status.includes("C")
      ? t("Copied")
      : status.includes("D")
        ? t("Deleted")
        : status.includes("A")
          ? t("Added")
          : t("Modified");
  return { label, stage };
}

function GitDiff({ git, path }: { git: WorkspaceGit; path: string }) {
  const { t } = useT();
  const read = useWorkbench(git.client, {
    kind: "workspace-git",
    location: git.location,
    detail: { kind: "diff", path },
  });
  const detail =
    read.value?.kind === "workspace-git" ? read.value.detail : undefined;
  if (read.loading) return <p role="status">{t("Reading…")}</p>;
  if (read.error || detail?.kind !== "diff")
    return (
      <p role="alert">
        {t("Cannot read these changes. Refresh the list and try again.")}
      </p>
    );
  return (
    <SectionBoundary area="preview" resetKey={path}>
      <Suspense fallback={<p role="status">{t("Reading…")}</p>}>
        <div className="git-patch">
          {detail.staged && (
            <>
              <h3>{t("Staged changes")}</h3>
              <LazyDiffView text={detail.staged} />
            </>
          )}
          {detail.unstaged && (
            <>
              <h3>{t("Unstaged changes")}</h3>
              <LazyDiffView text={detail.unstaged} />
            </>
          )}
          {detail.binary ? (
            <p>{t("Binary content is not shown.")}</p>
          ) : (
            !detail.staged &&
            !detail.unstaged &&
            !detail.truncated && <p>{t("No text changes to display.")}</p>
          )}
          {detail.truncated && <p>{t("Only part of this diff is shown.")}</p>}
        </div>
      </Suspense>
    </SectionBoundary>
  );
}

export function WorkspaceGitDialog({
  git,
  onClose,
}: {
  git: WorkspaceGit;
  onClose(): void;
}) {
  const { t } = useT();
  const [selected, select] = useState<string>();
  const list = useWorkbench(git.client, {
    kind: "workspace-git",
    location: git.location,
    detail: { kind: "list" },
  });
  const snapshot =
    list.value?.kind === "workspace-git" ? list.value : undefined;
  const detail = snapshot?.detail;
  const status = snapshot ?? git.status;
  return (
    <ActionDialog title={t("Git workspace status")} onClose={onClose}>
      <div className="git-changes">
        <div className="git-ref">
          <FiGitBranch aria-hidden="true" />
          <strong>
            {status.detached ? t("Detached HEAD") : (status.branch ?? "HEAD")}
          </strong>
          <span>{status.upstream ?? t("No upstream configured")}</span>
          <button
            className="ghost"
            type="button"
            onClick={() => {
              select(undefined);
              list.refresh();
            }}
            disabled={list.loading}
          >
            <FiRefreshCw aria-hidden="true" />
            {t("Refresh")}
          </button>
        </div>
        {list.loading ? (
          <p role="status">{t("Reading…")}</p>
        ) : list.error || detail?.kind !== "list" ? (
          <p role="alert">
            {t("Cannot read these changes. Refresh the list and try again.")}
          </p>
        ) : (
          <>
            {detail.truncated && (
              <p role="status">
                {t("Some files are omitted due to size or access limits.")}
              </p>
            )}
            {!detail.truncated && !detail.files.length && (
              <p role="status">{t("Working tree clean")}</p>
            )}
            {detail.files.map(({ path, status, from }) => {
              const expanded = selected === path;
              const { label, stage } = describeChange(status, t);
              return (
                <div className="git-file" key={path}>
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => select(expanded ? undefined : path)}
                  >
                    {expanded ? (
                      <FiChevronDown aria-hidden="true" />
                    ) : (
                      <FiChevronRight aria-hidden="true" />
                    )}
                    <span className="git-change-kind" data-status={status}>
                      {label}
                    </span>
                    <bdi dir="ltr">
                      {from && <span>{from} → </span>}
                      {path}
                    </bdi>
                    {stage && <small>{stage}</small>}
                  </button>
                  {expanded && <GitDiff git={git} path={path} />}
                </div>
              );
            })}
          </>
        )}
      </div>
    </ActionDialog>
  );
}
