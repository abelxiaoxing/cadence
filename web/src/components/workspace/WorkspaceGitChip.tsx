import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FiArrowRight, FiGitBranch } from "react-icons/fi";
import type { WorkspaceGit } from "../../client/use-workspace-git";
import { useT } from "../../i18n/locale";
import { WorkspaceGitDialog } from "./WorkspaceGitDialog";

export function WorkspaceGitChip({ git }: { git?: WorkspaceGit }) {
  return git ? (
    <GitButton key={`${git.location.id}:${git.location.cwd}`} git={git} />
  ) : null;
}

function GitButton({ git }: { git: WorkspaceGit }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const restoring = useRef(false);
  const [tip, setTip] = useState<DOMRect>();
  const { branch, detached, dirty, untracked, ahead, behind, upstream } =
    git.status;
  const name = detached ? t("Detached HEAD") : (branch ?? "HEAD");
  const tracking = upstream ?? t("No upstream configured");
  const counts = [
    { symbol: "●", label: t("Changed"), value: dirty, tone: "dirty" },
    { symbol: "?", label: t("Untracked"), value: untracked, tone: "untracked" },
    { symbol: "↑", label: t("Ahead of upstream"), value: ahead, tone: "ahead" },
    { symbol: "↓", label: t("Behind upstream"), value: behind, tone: "behind" },
  ];
  const stats = upstream || ahead || behind ? counts : counts.slice(0, 2);
  const action = t("View file changes");
  return (
    <>
      <button
        type="button"
        className="composer-git"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={[
          t("Git workspace status"),
          name,
          tracking,
          ...stats.map(({ label, value }) => `${label} ${value}`),
          action,
        ].join(" · ")}
        onMouseEnter={(e) => setTip(e.currentTarget.getBoundingClientRect())}
        onMouseLeave={() => setTip(undefined)}
        onFocus={(e) => {
          if (restoring.current) {
            restoring.current = false;
            return;
          }
          if (e.currentTarget.matches(":focus-visible"))
            setTip(e.currentTarget.getBoundingClientRect());
        }}
        onBlur={() => setTip(undefined)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && tip) {
            e.stopPropagation();
            setTip(undefined);
          }
        }}
        onClick={(e) => {
          e.currentTarget.focus({ preventScroll: true });
          setTip(undefined);
          setOpen(true);
        }}
      >
        <FiGitBranch aria-hidden="true" />
        <span className="composer-git-branch">{branch ?? "HEAD"}</span>
        {counts.map(
          ({ symbol, value, tone }) =>
            value > 0 && (
              <span key={tone} className={`composer-git-${tone}`}>
                {symbol}
                {value}
              </span>
            ),
        )}
      </button>
      {tip &&
        !open &&
        createPortal(
          <div
            role="tooltip"
            className="git-tip"
            style={{
              left: `clamp(8px, ${tip.left + tip.width / 2}px - var(--tip-width) / 2, 100vw - var(--tip-width) - 8px)`,
              ...(tip.top > window.innerHeight / 2
                ? { bottom: window.innerHeight - tip.top + 8 }
                : { top: tip.bottom + 8 }),
            }}
          >
            <strong>
              <FiGitBranch aria-hidden="true" />
              {name}
            </strong>
            <span>{tracking}</span>
            <dl>
              {stats.map(({ label, symbol, value, tone }) => (
                <div key={tone}>
                  <dt>
                    <b className={`composer-git-${tone}`}>{symbol}</b>
                    {label}
                  </dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            <span className="git-tip-action">
              {action}
              <FiArrowRight aria-hidden="true" />
            </span>
          </div>,
          document.body,
        )}
      {open &&
        createPortal(
          <WorkspaceGitDialog
            git={git}
            onClose={() => {
              restoring.current = true;
              setOpen(false);
            }}
          />,
          document.body,
        )}
    </>
  );
}
