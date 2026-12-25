/** Compact read-only Git branch and dirty counter chip shared by composers. */
import { FiGitBranch } from "react-icons/fi";
import type { WorkspaceGit } from "../../client/use-workspace-git";
import { useT } from "../../i18n/locale";

export function WorkspaceGitChip({ git }: { git?: WorkspaceGit }) {
  const { t } = useT();
  if (!git) return null;
  const title = [
    git.branch ?? "HEAD",
    git.ahead ? `↑${git.ahead}` : "",
    git.behind ? `↓${git.behind}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    // biome-ignore lint/a11y/useSemanticElements: compact read-only Git badge inside composer toolbar
    <span
      className="composer-git"
      role="group"
      aria-label={t("Git workspace status")}
      title={title}
    >
      <FiGitBranch aria-hidden="true" />
      <span className="composer-git-branch">{git.branch ?? "HEAD"}</span>
      {git.dirty > 0 && (
        <span className="composer-git-dirty">●{git.dirty}</span>
      )}
      {git.untracked > 0 && (
        <span className="composer-git-untracked">?{git.untracked}</span>
      )}
      {git.ahead > 0 && (
        <span className="composer-git-ahead">↑{git.ahead}</span>
      )}
      {git.behind > 0 && (
        <span className="composer-git-behind">↓{git.behind}</span>
      )}
    </span>
  );
}
